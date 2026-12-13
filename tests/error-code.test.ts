import test from "node:test";
import assert from "node:assert/strict";
import { safeErrorCode } from "../lib/error-code";
test("database failures retain safe classification without exposing driver details",()=>{
  assert.equal(safeErrorCode({errorCode:"P1001",message:"private connection string"}),"DATABASE_UNREACHABLE");
  assert.equal(safeErrorCode({code:"P1000",message:"private credentials"}),"DATABASE_AUTH_FAILED");
  assert.equal(safeErrorCode({code:"P2024"}),"DATABASE_POOL_TIMEOUT");
  assert.equal(safeErrorCode(new Error("MARELVI_FEED_TIMEOUT")),"MARELVI_FEED_TIMEOUT");
  assert.equal(safeErrorCode(new Error("postgres://private.invalid")),"INTERNAL_ERROR");
});
