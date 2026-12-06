import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typedRoutes: false,
  serverExternalPackages: ["bullmq", "ioredis", "pg"],
};

export default nextConfig;
