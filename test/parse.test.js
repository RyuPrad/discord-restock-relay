import test from "node:test";
import assert from "node:assert/strict";

import { parseMessage } from "../src/parse.js";

test("keeps the existing embed URL behavior used by restock alerts", () => {
  const alert = parseMessage({
    embeds: [
      {
        title: "Pokemon Center item",
        url: "https://example.com/product/pokemon-center-item",
        fields: [{ name: "Stock", value: "In stock" }],
      },
    ],
    components: [
      {
        components: [
          { type: 2, style: 5, label: "View", url: "https://example.com/other" },
        ],
      },
    ],
  });

  assert.equal(alert.url, "https://example.com/product/pokemon-center-item");
  assert.equal(alert.title, "Pokemon Center item");
});

test("extracts a MonitorRSS destination URL from a nested View button", () => {
  const alert = parseMessage({
    embeds: [
      {
        title: "Show HN: ContextVault – Shared memory layer for your AI and your team",
        description: "Hi HN,\n\nI'm Kevin. I built ContextVault because I kept running into the same problem with AI tools.",
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 5,
            label: "View",
            url: "https://example.com/context-vault",
          },
        ],
      },
    ],
  });

  assert.deepEqual(alert, {
    url: "https://example.com/context-vault",
    title: "Show HN: ContextVault – Shared memory layer for your AI and your team",
    price: null,
    sku: null,
    stock: null,
    outOfStock: false,
  });
});

test("uses the first article URL in an RSS embed description", () => {
  const alert = parseMessage({
    embeds: [
      {
        title: "Show HN: Sx 2.0 – Share AI skills with your team through a Dropbox folder",
        description: [
          "Article URL: https://sleuth-io.github.io/sx/2026/07/10/your-dropbox-is-now-a-skill-server.html",
          "Comments URL: https://news.ycombinator.com/item?id=48900319",
          "Points: 3",
        ].join("\n\n"),
      },
    ],
  });

  assert.equal(
    alert.url,
    "https://sleuth-io.github.io/sx/2026/07/10/your-dropbox-is-now-a-skill-server.html",
  );
});

test("returns null for an empty or linkless message", () => {
  assert.equal(parseMessage(null), null);
  assert.equal(parseMessage({ content: "no link here", embeds: [] }), null);
});
