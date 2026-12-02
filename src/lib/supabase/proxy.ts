import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, cspHeaderName } from "@/lib/csp";
import { fetchWithDeadline } from "./fetch";

const PUBLIC_PATHS = ["/login", "/offline", "/robots.txt", "/manifest.webmanifest", "/sw.js", "/icons"];

/** Refreshes the Supabase session cookie on every request and gates unauthenticated page access. */
export async function updateSession(request: NextRequest) {
  // A fresh nonce per request. Next.js reads it from the REQUEST's CSP header and stamps it on its own inline scripts.
  const nonce = btoa(crypto.randomUUID());
  const headerName = cspHeaderName();
  const csp = buildCsp(nonce, { dev: process.env.NODE_ENV !== "production", supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL, upgradeInsecure: (process.env.NEXT_PUBLIC_APP_URL ?? "").startsWith("https://") });
  const forward = () => {
    const headers = new Headers(request.headers);
    headers.set("x-nonce", nonce);
    headers.set(headerName, csp);
    const res = NextResponse.next({ request: { headers } });
    res.headers.set(headerName, csp);
    return res;
  };
  let response = forward();
  const supabase = createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(list) {
        list.forEach(({ name, value }) => request.cookies.set(name, value));
        response = forward();
        list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
    global: { fetch: fetchWithDeadline },
  });

  const { data } = await supabase.auth.getClaims();
  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PATHS.some((p) => path === p || path.startsWith(p + "/"));
  // API routes answer 401 JSON themselves; only pages redirect.
  if (!data?.claims && !isPublic && !path.startsWith("/api/")) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", path);
    const redirect = NextResponse.redirect(url);
    redirect.headers.set(headerName, csp);
    return redirect;
  }
  return response;
}
