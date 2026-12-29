// Deploy from the repository root. Only the static web artifact is built here;
// the long-running treasury API and its reconciliation worker need a separate host.
const rawApiOrigin = process.env.REVO_API_ORIGIN?.trim();
let apiOrigin;

if (rawApiOrigin) {
  const url = new URL(rawApiOrigin);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('REVO_API_ORIGIN must be an HTTPS origin without a path or credentials.');
  }
  apiOrigin = url.origin;
}

const pageRoutes = ['docs', 'privacy', 'terms', 'risk', 'app', 'connect', 'dashboard'];

export const config = {
  framework: null,
  installCommand: 'pnpm install --frozen-lockfile',
  buildCommand: 'pnpm --filter @workspace/revo-treasury run build',
  outputDirectory: 'artifacts/revo-treasury/dist/public',
  // The console can move money with one click, so no other site may frame it.
  // Written inline: Vercel reads this file statically and drops references here.
  headers: [
    {
      source: '/(.*)',
      headers: [
        { key: 'X-Frame-Options', value: 'DENY' },
        {
          key: 'Content-Security-Policy',
          value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
        },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
      ],
    },
  ],
  rewrites: [
    ...(apiOrigin
      ? [
          { source: '/api/:path*', destination: `${apiOrigin}/api/:path*` },
          // Where Claude and ChatGPT look up how to sign in to /api/mcp.
          ...['protected-resource', 'authorization-server'].flatMap((name) =>
            ['', '/api/mcp'].map((suffix) => ({
              source: `/.well-known/oauth-${name}${suffix}`,
              destination: `${apiOrigin}/api/oauth/${name}`,
            })),
          ),
        ]
      : []),
    ...pageRoutes.flatMap((page) => [
      { source: `/${page}`, destination: `/${page}.html` },
      { source: `/${page}/`, destination: `/${page}.html` },
    ]),
  ],
};