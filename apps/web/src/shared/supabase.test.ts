import { describe, expect, it } from "vitest";
import { apiUrlFor } from "./supabase";

describe("apiUrlFor", () => {
  it("pins the hosted /api to the database's region, so its many queries don't cross countries", () => {
    expect(apiUrlFor("https://abc.supabase.co")).toBe("https://abc.supabase.co/functions/v1/api?forceFunctionRegion=ap-south-1");
  });

  it("leaves a local Supabase alone", () => {
    expect(apiUrlFor("http://127.0.0.1:54321")).toBe("http://127.0.0.1:54321/functions/v1/api");
  });
});
