export type AuthStatus = {
  stage: "idle" | "credentials" | "sms" | "device" | "saved" | "expired";
  resendAt?: number;
  error?: string;
};

export type AuthAction =
  | { action: "start" }
  | { action: "credentials"; username: string; password: string }
  | { action: "restore"; version: string }
  | { action: "cancel" }
  | { action: "sendSMS" | "sms"; code: string }
  | { action: "device"; trust: boolean };
