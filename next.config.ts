import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["tdesign-react"],
  devIndicators: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
};
export default config;
