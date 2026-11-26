import { Router, type Request, type Response } from "express";
import { getDb } from "../db/connection.js";
import type { ProductRow, OrderRow, OrderItemRow } from "../db/models.js";

export const storeRouter = Router();

// GET /api/products — List all products with current stock
storeRouter.get("/api/products", (_req: Request, res: Response) => {
  const db = getDb();
  const products = db
    .prepare("SELECT * FROM products ORDER BY category, name")
    .all() as ProductRow[];
  res.json({ products });
});

// GET /api/orders — List recent orders with their line items
storeRouter.get("/api/orders", (_req: Request, res: Response) => {
  const db = getDb();
  const orders = db
    .prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT 15")
    .all() as OrderRow[];

  const orderIds = orders.map((o) => o.id);
  if (orderIds.length === 0) {
    res.json({ orders: [] });
    return;
  }

  const placeholders = orderIds.map(() => "?").join(", ");
  const items = db
    .prepare(`SELECT * FROM order_items WHERE order_id IN (${placeholders})`)
    .all(...orderIds) as OrderItemRow[];

  const itemsByOrder = new Map<string, OrderItemRow[]>();
  for (const item of items) {
    const list = itemsByOrder.get(item.order_id) || [];
    list.push(item);
    itemsByOrder.set(item.order_id, list);
  }

  res.json({
    orders: orders.map((o) => ({
      ...o,
      items: itemsByOrder.get(o.id) || [],
    })),
  });
});

// POST /api/orders — Place a new order from the storefront
storeRouter.post("/api/orders", (req: Request, res: Response) => {
  const db = getDb();
  const { customer_email, shipping_address, items } = req.body as {
    customer_email?: string;
    shipping_address?: string;
    items?: { product_id: string; quantity: number }[];
  };

  if (!items || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: "Order must contain at least one item." });
    return;
  }

  try {
    const placeOrder = db.transaction(() => {
      const countRow = db
        .prepare("SELECT COUNT(*) as count FROM orders")
        .get() as { count: number };
      const orderId = `ORD-${String(1001 + countRow.count).padStart(4, "0")}`;
      const now = new Date().toISOString();
      const estDelivery = new Date(Date.now() + 5 * 86400000)
        .toISOString()
        .split("T")[0]!;

      let totalAmount = 0;
      const lineItems: Omit<OrderItemRow, "id">[] = [];

      for (const reqItem of items) {
        const product = db
          .prepare("SELECT * FROM products WHERE id = ?")
          .get(reqItem.product_id) as ProductRow | undefined;

        if (!product) {
          throw new Error(`Product ${reqItem.product_id} not found.`);
        }
        if (product.stock_quantity < reqItem.quantity) {
          throw new Error(
            `Insufficient stock for ${product.name} (${product.stock_quantity} available).`
          );
        }

        totalAmount += product.price * reqItem.quantity;
        lineItems.push({
          order_id: orderId,
          product_id: product.id,
          product_name: product.name,
          quantity: reqItem.quantity,
          unit_price: product.price,
        });

        db.prepare(
          "UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ?"
        ).run(reqItem.quantity, product.id);
      }

      totalAmount = Math.round(totalAmount * 100) / 100;
      const email = customer_email?.trim() || "alice.johnson@email.com";
      const address =
        shipping_address?.trim() || "123 Oak St, Portland, OR 97201";

      db.prepare(
        `INSERT INTO orders (id, customer_id, customer_email, status, total_amount, shipping_address, tracking_number, estimated_delivery, created_at, updated_at)
         VALUES (?, ?, ?, 'processing', ?, ?, NULL, ?, ?, ?)`
      ).run(
        orderId,
        "CUST-001",
        email,
        totalAmount,
        address,
        estDelivery,
        now,
        now
      );

      const insertItem = db.prepare(
        "INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price) VALUES (?, ?, ?, ?, ?)"
      );
      for (const li of lineItems) {
        insertItem.run(
          li.order_id,
          li.product_id,
          li.product_name,
          li.quantity,
          li.unit_price
        );
      }

      return {
        id: orderId,
        status: "processing",
        total_amount: totalAmount,
        estimated_delivery: estDelivery,
        items: lineItems,
      };
    });

    const created = placeOrder();
    res.status(201).json({ order: created });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to place order",
    });
  }
});