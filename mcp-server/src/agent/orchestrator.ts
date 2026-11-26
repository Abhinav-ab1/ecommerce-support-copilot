import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions.js";
import { config } from "../config.js";
import type { OrderStatus, ProductCategory } from "../db/models.js";
import { cancelOrder } from "../tools/cancel-order.js";
import { orderLookup } from "../tools/order-lookup.js";
import { inventoryCheck } from "../tools/inventory-check.js";
import { policySearch } from "../tools/policy-search.js";
import { ORCHESTRATOR_SYSTEM_PROMPT } from "./prompts.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export interface PendingAction {
  tool: "cancel_order";
  order_id: string;
  reason?: string;
  total_amount: number;
  items: { product_name: string; quantity: number }[];
}

export interface OrchestratorResult {
  response: string;
  toolCalls: ToolCallRecord[];
  pendingAction?: PendingAction;
}

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  result: string;
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

const TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "order_lookup",
      description:
        "Look up order details by order ID, customer email, or order status. " +
        "Returns full order information including line items, tracking number, " +
        "and estimated delivery date.",
      parameters: {
        type: "object",
        properties: {
          order_id: {
            type: "string",
            description: "Order ID like ORD-1001",
          },
          email: {
            type: "string",
            description: "Customer email address",
          },
          status: {
            type: "string",
            enum: [
              "pending",
              "processing",
              "shipped",
              "delivered",
              "cancelled",
              "returned",
            ],
            description: "Filter by order status",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inventory_check",
      description:
        "Check product inventory and stock levels. Search by product ID, " +
        "product name (partial match supported), or product category.",
      parameters: {
        type: "object",
        properties: {
          product_id: {
            type: "string",
            description: "Product ID like PROD-001",
          },
          product_name: {
            type: "string",
            description: "Product name or partial name to search",
          },
          category: {
            type: "string",
            enum: [
              "electronics",
              "clothing",
              "home_garden",
              "sports",
              "books",
              "toys",
            ],
            description: "Product category filter",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "policy_search",
      description:
        "Search company policy documents. Covers returns, shipping, " +
        "compensation, and warranty policies. Use for questions about " +
        "refunds, return windows, shipping times, or compensation.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Natural language question about policies, e.g. 'what is the return policy for electronics?'",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_order",
      description:
        "Cancel a customer order by order ID and restore product stock. " +
        "Only works if the order status is 'pending' or 'processing'. " +
        "Always check the order first or verify eligibility.",
      parameters: {
        type: "object",
        properties: {
          order_id: {
            type: "string",
            description: "Order ID to cancel, e.g. ORD-1001",
          },
          reason: {
            type: "string",
            description: "Optional cancellation reason provided by the customer",
          },
        },
        required: ["order_id"],
      },
    },
  },
];

// ─── Tool Executor ───────────────────────────────────────────────────────────

async function executeTool(
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  switch (name) {
    case "order_lookup": {
      const results = orderLookup({
        order_id: args.order_id as string | undefined,
        email: args.email as string | undefined,
        status: args.status as OrderStatus | undefined,
      });
      return results.length > 0
        ? JSON.stringify(results, null, 2)
        : "No orders found matching the given criteria.";
    }

    case "inventory_check": {
      const results = inventoryCheck({
        product_id: args.product_id as string | undefined,
        product_name: args.product_name as string | undefined,
        category: args.category as ProductCategory | undefined,
      });
      return results.length > 0
        ? JSON.stringify(results, null, 2)
        : "No products found matching the given criteria.";
    }

    case "policy_search": {
      const rawTopK = args.top_k;
      const top_k = rawTopK != null ? Number(rawTopK) : undefined;
      const results = await policySearch({
        query: args.query as string,
        top_k: Number.isNaN(top_k) ? undefined : top_k,
      });
      if (results.results.length === 0) {
        return "No relevant policy information found.";
      }
      return results.results
        .map(
          (chunk) =>
            `[Source: ${chunk.source}, Relevance: ${(chunk.score * 100).toFixed(1)}\%]\n${chunk.text}`
        )
        .join("\n\n---\n\n");
    }

    case "cancel_order": {
      const result = cancelOrder(
        args.order_id as string,
        args.reason as string | undefined
      );
      return JSON.stringify(result, null, 2);
    }

    default:
      return `Unknown tool: ${name}`;
  }
}

// ─── Orchestrator ────────────────────────────────────────────────────────────

const MAX_ITERATIONS = 5;

export async function orchestrate(
  userMessage: string,
  conversationHistory: ConversationMessage[] = [],
  confirmed = false
): Promise<OrchestratorResult> {
  const client = new OpenAI({
    baseURL: config.llm.baseUrl,
    apiKey: config.llm.apiKey,
  });

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: ORCHESTRATOR_SYSTEM_PROMPT },
    ...conversationHistory.map((msg) => ({
      role: msg.role as "user" | "assistant",
      content: msg.content,
    })),
    { role: "user", content: userMessage },
  ];

  const toolCallRecords: ToolCallRecord[] = [];

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    const response = await client.chat.completions.create({
      model: config.llm.model,
      messages,
      tools: TOOLS,
      temperature: 0.3,
    });

    const choice = response.choices[0];
    if (!choice) {
      return {
        response: "I'm sorry, I wasn't able to process your request.",
        toolCalls: toolCallRecords,
      };
    }

    const assistantMessage = choice.message;

    if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
      messages.push(assistantMessage);

      for (const toolCall of assistantMessage.tool_calls) {
        const args = JSON.parse(toolCall.function.arguments) as Record<
          string,
          unknown
        >;

        // ─── Human-in-the-Loop Guardrail for Destructive Mutations ─────────
        if (toolCall.function.name === "cancel_order" && !confirmed) {
          const orderId = String(args.order_id || "").trim().toUpperCase();
          const matchingOrders = orderLookup({ order_id: orderId });
          const targetOrder = matchingOrders[0];

          if (
            targetOrder &&
            (targetOrder.status === "pending" ||
              targetOrder.status === "processing")
          ) {
            console.log(
              `  [HITL Guardrail] Paused cancel_order(${orderId}) pending user confirmation`
            );

            toolCallRecords.push({
              tool: "cancel_order (awaiting_approval)",
              args,
              result: `Paused for user confirmation on order ${orderId}`,
            });

            return {
              response: `I verified that order **${orderId}** is currently **${targetOrder.status}** and eligible for cancellation. Please confirm below to cancel the order and restock the items.`,
              toolCalls: toolCallRecords,
              pendingAction: {
                tool: "cancel_order",
                order_id: orderId,
                reason: args.reason as string | undefined,
                total_amount: targetOrder.total_amount,
                items: targetOrder.items.map((i) => ({
                  product_name: i.product_name,
                  quantity: i.quantity,
                })),
              },
            };
          }
        }

        console.log(
          `  [Tool] ${toolCall.function.name}(${JSON.stringify(args)})`
        );

        const result = await executeTool(toolCall.function.name, args);

        toolCallRecords.push({
          tool: toolCall.function.name,
          args,
          result:
            result.length > 500
              ? result.substring(0, 500) + "... (truncated)"
              : result,
        });

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: result,
        });
      }

      continue;
    }

    return {
      response:
        assistantMessage.content ||
        "I'm sorry, I wasn't able to generate a response.",
      toolCalls: toolCallRecords,
    };
  }

  return {
    response:
      "I gathered some information but reached my processing limit. " +
      "Please try a more specific question.",
    toolCalls: toolCallRecords,
  };
}