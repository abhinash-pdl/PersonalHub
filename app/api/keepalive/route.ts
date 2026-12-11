import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The placeholder shipped in .env.local must never act as a real token:
// anyone who has seen the repo/docs would know it.
const PLACEHOLDER_TOKEN = 'change-me-to-a-random-string';
// Real table queried below. RLS returns [] for the anon key, which is fine:
// PostgREST still executes the query against Postgres, and that database
// activity is what stops Supabase pausing a free-tier project.
const PING_TABLE = 'notes';

function suppliedToken(request: Request): string | null {
  const url = new URL(request.url);
  const fromQuery = url.searchParams.get('token');
  if (fromQuery) return fromQuery;

  const auth = request.headers.get('authorization') ?? '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();

  return request.headers.get('x-keepalive-token');
}

function tokenMatches(supplied: string | null, expected: string): boolean {
  if (!supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface PingResult {
  status: number;
  ms: number;
  error?: string;
}

async function pingSupabaseOnce(): Promise<PingResult> {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, '');
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!base || !key) {
    return { status: 0, ms: 0, error: 'NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY not configured' };
  }

  const started = Date.now();
  try {
    const res = await fetch(`${base}/rest/v1/${PING_TABLE}?select=id&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    await res.text().catch(() => '');
    return { status: res.status, ms: Date.now() - started };
  } catch (e) {
    return { status: 0, ms: Date.now() - started, error: (e as Error).message };
  }
}

async function pingSupabase(): Promise<PingResult> {
  // One retry absorbs transient PostgREST cold-start responses
  // (e.g. 503 PGRST002 "schema cache retrying") without hiding a
  // persistent outage: a second failure is still reported as an error.
  const first = await pingSupabaseOnce();
  if ((first.status >= 200 && first.status < 300) || (first.status > 0 && first.status < 500)) {
    return first;
  }
  await new Promise((r) => setTimeout(r, 2_000));
  return pingSupabaseOnce();
}

export async function GET(request: Request) {
  const expectedToken = process.env.KEEPALIVE_TOKEN?.trim();
  if (expectedToken && expectedToken !== PLACEHOLDER_TOKEN) {
    if (!tokenMatches(suppliedToken(request), expectedToken)) {
      return NextResponse.json(
        { ok: false, reason: 'bad token' },
        { status: 401, headers: { 'cache-control': 'no-store' } },
      );
    }
  }

  const supabase = await pingSupabase();
  const ok = supabase.status >= 200 && supabase.status < 300;

  return NextResponse.json(
    {
      ok,
      at: new Date().toISOString(),
      checks: {
        supabase_database: supabase.error
          ? `ERROR ${supabase.error} (${supabase.ms}ms)`
          : `${supabase.status} (${supabase.ms}ms)`,
      },
    },
    { status: ok ? 200 : 502, headers: { 'cache-control': 'no-store' } },
  );
}
