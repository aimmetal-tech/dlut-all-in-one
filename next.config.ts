import type { NextConfig } from "next";

const config: NextConfig = {
  output: process.env.DLUT_STANDALONE === "1" ? "standalone" : undefined,
  outputFileTracingIncludes: {
    "/api/agent/chat": [
      "./src/lib/agent/{search-worker,retrieval,semantic,calendar}.ts",
      "./src/lib/notices/{index,feed,bm25,vectors,embedding,hnsw}.ts", "./src/lib/site/paths.ts",
      "./node_modules/usearch/prebuilds/" + process.platform + "-" + process.arch + "/*.node",
    ],
  },
  serverExternalPackages: ["usearch"],
  transpilePackages: ["tdesign-react"],
  devIndicators: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
};
export default config;
