import assert from "node:assert/strict";
import test from "node:test";
import { DecisionClient, DecisionError } from "../decisions/client.ts";

test("decision requests use the configured connection and decline redirects", async () => {
  const client = new DecisionClient({
    baseUrl: "https://model.example/base/",
    apiKey: "unit-test-value",
    fetch: async (url, options) => {
      assert.equal(url, "https://model.example/base/api/tags");
      assert.equal(options?.redirect, "error");
      assert.equal(new Headers(options?.headers).get("authorization"), "Bearer unit-test-value");
      return Response.json({ models: [{ name: "sample:latest", capabilities: ["decision"] }] });
    },
  });
  assert.deepEqual((await client.models()).map(({ name }) => name), ["sample"]);
});

test("decision service errors expose a status without provider diagnostics", async () => {
  const client = new DecisionClient({
    baseUrl: "https://model.example",
    fetch: async () => new Response("Internal provider diagnostics", { status: 502 }),
  });
  await assert.rejects(client.models(), (error) =>
    error instanceof DecisionError && error.status === 502 &&
    error.message === "Decision service returned HTTP 502.");
});

test("an authenticated decision service outside loopback requires HTTPS", () => {
  assert.throws(() => new DecisionClient({
    baseUrl: "http://model.example",
    apiKey: "unit-test-value",
  }), /requires HTTPS/);
});
