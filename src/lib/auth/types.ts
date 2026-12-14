export type AuthStatus = {
  stage: "idle" | "credentials" | "sms" | "device" | "saved" | "expired";
  autoLogin?: "off" | "on" | "paused" | "unavailable";
  resendAt?: number;
  error?: string;
};

export type AuthAction =
  | { action: "start" }
  | { action: "credentials"; username: string; password: string; remember?: boolean }
  | { action: "restore"; version?: string }
  | { action: "forget" | "cancel" }
  | { action: "sendSMS" | "sms"; code: string }
  | { action: "device"; trust: boolean };
