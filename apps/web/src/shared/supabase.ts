import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readSupabaseEnv, resolveSupabaseConfig } from "./supabase-config";

let client: SupabaseClient | undefined;

/** Created on first use, so fixture and emulator builds never need Supabase settings. */
export function supabase(): SupabaseClient {
  client ??= (() => {
    const { url, anonKey } = resolveSupabaseConfig(readSupabaseEnv());
    return createClient(url, anonKey, { auth: { flowType: "pkce", persistSession: true, detectSessionInUrl: true } });
  })();
  return client;
}

/**
 * The database is in Mumbai. Left alone, the hosted function runs in the region nearest the caller
 * (Singapore for Bangladesh), and each of a message's ~80 sequential queries crosses countries.
 */
const DATABASE_REGION = "ap-south-1";

export function apiUrlFor(baseUrl: string): string {
  const url = `${baseUrl}/functions/v1/api`;
  return new URL(baseUrl).hostname.endsWith(".supabase.co") ? `${url}?forceFunctionRegion=${DATABASE_REGION}` : url;
}

export function apiUrl(): string {
  return apiUrlFor(resolveSupabaseConfig(readSupabaseEnv()).url);
}
