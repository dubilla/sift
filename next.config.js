/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [
      {
        // The approval page must not be framed, or a site could trick a click on Allow.
        source: "/oauth/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

module.exports = nextConfig
