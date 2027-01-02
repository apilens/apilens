import { describe, expect, it } from "vitest";
import { spanTitle } from "./span-title";

describe("spanTitle", () => {
  it("names a SQL statement by its operation and table", () => {
    expect(spanTitle("UPDATE products SET stock = stock - $1 WHERE id = $2").title).toBe("UPDATE products");
    expect(spanTitle("SELECT ? FROM customers WHERE id = ?").title).toBe("SELECT customers");
    expect(spanTitle('INSERT INTO "order_items" (order_id, qty) VALUES ($1, $2)').title).toBe("INSERT order_items");
    expect(spanTitle("delete from public.carts where id = 1").title).toBe("DELETE public.carts");
  });

  it("keeps statements without a table as they are", () => {
    expect(spanTitle("BEGIN")).toEqual({ title: "BEGIN", detail: "" });
    expect(spanTitle("COMMIT")).toEqual({ title: "COMMIT", detail: "" });
  });

  it("writes an outgoing call as method and path, the host beside it", () => {
    expect(spanTitle("POST http://inventory:3000/reservations?x=1")).toEqual({ title: "POST /reservations", detail: "inventory:3000" });
  });

  it("leaves other names alone", () => {
    expect(spanTitle("POST /orders")).toEqual({ title: "POST /orders", detail: "" });
    expect(spanTitle("update_book")).toEqual({ title: "update_book", detail: "" });
  });
});
