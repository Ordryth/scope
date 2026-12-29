import { NextResponse, type NextRequest } from 'next/server';

export function middleware(request: NextRequest) {
  const defaultOrigin =
    process.env.NODE_ENV === 'development' ? 'http://127.0.0.1:3000' : undefined;
  const origin = process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || defaultOrigin;
  if (!origin)
    return NextResponse.json(
      { error: { message: 'Dashboard API origin is not configured.' } },
      { status: 503 },
    );
  const upstream = new URL(origin);
  upstream.pathname = request.nextUrl.pathname;
  upstream.search = request.nextUrl.search;
  return NextResponse.rewrite(upstream);
}

export const config = { matcher: '/v1/:path*' };
