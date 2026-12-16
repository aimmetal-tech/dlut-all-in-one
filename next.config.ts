import type { NextConfig } from "next";

const config: NextConfig = {
  output: process.env.DLUT_STANDALONE === "1" ? "standalone" : undefined,
  serverExternalPackages: ["pg", "@xberg-io/xberg"],
  transpilePackages: ["tdesign-react"],
  devIndicators: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
};
export default config;
