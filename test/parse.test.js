import test from "node:test";
import assert from "node:assert/strict";
import { parseMessage } from "../src/parse.js";

test("parses the existing Kazx restock embed format", () => {
  assert.deepEqual(parseMessage({
    content: "",
    embeds: [{
      title: "Example Product",
      url: "https://shop.example/product",
      fields: [
        { name: "Price", value: "$19.99" },
        { name: "SKU", value: "ABC-123" },
        { name: "Stock", value: "In stock" },
      ],
    }],
  }), {
    url: "https://shop.example/product",
    title: "Example Product",
    price: "$19.99",
    sku: "ABC-123",
    stock: "In stock",
    outOfStock: false,
  });
});

test("parses a startups Article URL stored in an embed field", () => {
  const alert = parseMessage({
    content: "",
    embeds: [{
      title: "Startup funding update",
      fields: [{ name: "Article URL", value: "https://news.example/startup-round" }],
    }],
  });

  assert.equal(alert?.url, "https://news.example/startup-round");
  assert.equal(alert?.title, "Startup funding update");
});

test("parses a URL exposed only by a Discord View button", () => {
  const alert = parseMessage({
    content: "New startup article",
    embeds: [{ title: "New startup article" }],
    components: [{
      type: 1,
      components: [{ type: 2, style: 5, label: "View", url: "https://news.example/button-only" }],
    }],
  });

  assert.equal(alert?.url, "https://news.example/button-only");
  assert.equal(alert?.title, "New startup article");
});

test("ignores messages without any URL", () => {
  assert.equal(parseMessage({ content: "hello", embeds: [], components: [] }), null);
});

test("parses Discord Components V2 text and link buttons", () => {
  const result = parseMessage({
    content: "",
    embeds: [],
    components: [
      {
        type: 17,
        accent_color: 5814783,
        components: [
          {
            type: 10,
            content: "**Show HN: Example RSS reader**\nArticle URL: https://example.com/article\n\nPoints: 4",
          },
          {
            type: 1,
            components: [
              { type: 2, style: 5, label: "View", url: "https://example.com/article" },
            ],
          },
        ],
      },
    ],
  });

  assert.equal(result.title, "Show HN: Example RSS reader");
  assert.equal(result.url, "https://example.com/article");
});
