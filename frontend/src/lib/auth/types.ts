import type { components } from "../../api/schema";

export type LoginMethod = "web" | "whistle";
export type AuthStatus = components["schemas"]["SchoolStatus"] & {error?:string};

export type AuthAction =
  | { action: "start" }
  | { action: "credentials"; username: string; password: string; method?: LoginMethod; code?: string }
  | { action: "captcha"; code: string }
  | { action: "restore"; version: string }
  | { action: "cancel" }
  | { action: "sendSMS" | "sms"; code: string }
  | { action: "device"; trust: boolean };
