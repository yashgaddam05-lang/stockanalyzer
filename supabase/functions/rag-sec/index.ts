// rag-sec: fetches one SEC EDGAR archive document for RAG ingestion and streams it back unparsed.
// It exists because SEC refuses requests without a contact User-Agent, and that contact (SEC_USER_AGENT) is set
// on Supabase for refresh-filings, not on Vercel. Streaming the body through uses almost no CPU.
// POST { url } where url starts with https://www.sec.gov/Archives/. verify_jwt is on.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const USER_AGENT = (Deno.env.get("SEC_USER_AGENT") ?? "").trim() || "3xHunter research app (contact: site owner)";
const PREFIX = "https://www.sec.gov/Archives/";

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  let url = "";
  try {
    url = String((await req.json())?.url ?? "");
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }
  if (!url.startsWith(PREFIX) || url.includes("..")) return Response.json({ error: "Only SEC archive URLs." }, { status: 400 });
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "gzip, deflate" } });
  if (!res.ok || !res.body) return Response.json({ error: `SEC returned HTTP ${res.status}.` }, { status: 502 });
  return new Response(res.body, { headers: { "Content-Type": res.headers.get("content-type") ?? "text/html" } });
});
