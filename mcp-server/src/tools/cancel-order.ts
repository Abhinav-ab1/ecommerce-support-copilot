import { getDb } from "../db/connection.js";
import type { OrderRow, OrderItemRow } from "../db/models.js";

export interface CancelOrderResult {
  success: boolean;
  order_id: string;
  previous_status?: string;
  new_status?: string;
  restored_items?: { product_id: string; product_name: string; quantity: number }[];
  message: string;
}

export function cancelOrder(orderId: string, reason?: string): CancelOrderResult {
  const db = getDb();
  const normalizedId = orderId.trim().toUpperCase();

  const order = db
    .prepare("SELECT * FROM orders WHERE id = ?")
    .get(normalizedId) as OrderRow | undefined;

  if (!order) {
    return {
      success: false,
      order_id: normalizedId,
      message: `Order ${normalizedId} was not found in our system.`,
    };
  }

  // Enforce business rule: only pending or processing orders can be cancelled directly
  if (order.status !== "pending" && order.status !== "processing") {
    return {
      success: false,
      order_id: normalizedId,
      previous_status: order.status,
      message: `Order ${normalizedId} cannot be cancelled because its current status is '${order.status}'. Only 'pending' or 'processing' orders can be cancelled directly; shipped or delivered orders require a return request.`,
    };
  }

  const items = db
    .prepare("SELECT * FROM order_items WHERE order_id = ?")
    .all(normalizedId) as OrderItemRow[];

  const now = new Date().toISOString();

  // Atomic transaction: cancel order + restore stock quantities
  const executeCancellation = db.transaction(() => {
    db.prepare(
      "UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ?"
    ).run(now, normalizedId);

    const restockStmt = db.prepare(
      "UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?"
    );

    for (const item of items) {
      restockStmt.run(item.quantity, item.product_id);
    }
  });

  executeCancellation();

  return {
    success: true,
    order_id: normalizedId,
    previous_status: order.status,
    new_status: "cancelled",
    restored_items: items.map((i) => ({
      product_id: i.product_id,
      product_name: i.product_name,
      quantity: i.quantity,
    })),
    message: `Order ${normalizedId} has been successfully cancelled${
      reason ? ` (Reason: ${reason})` : ""
    }, and inventory has been restocked.`,
  };
}