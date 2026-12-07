import { handleRequest } from "./router";
import type { AppEnv } from "./types";

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
} satisfies ExportedHandler<AppEnv>;
