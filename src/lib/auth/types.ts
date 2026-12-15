export type LoginMethod = "web" | "whistle";

export type AuthStatus = {
  stage: "idle" | "credentials" | "sms" | "device" | "saved" | "expired";
  captcha?: boolean;
  resendAt?: number;
  error?: string;
  relogin?: true;
};

export type AuthAction =
  | { action: "start" }
  | { action: "credentials"; username: string; password: string; method?: LoginMethod }
  | { action: "captcha"; code: string }
  | { action: "restore"; version: string }
  | { action: "cancel" }
  | { action: "sendSMS" | "sms"; code: string }
  | { action: "device"; trust: boolean };
