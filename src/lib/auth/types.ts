export type AuthStatus = {
  webvpn?: boolean;
  stage: "idle" | "credentials" | "sms" | "device" | "saved" | "expired";
  resendAt?: number;
  error?: string;
};

export type AuthAction =
  | { action: "start" }
  | { action: "credentials"; username: string; password: string }
  | { action: "sendSMS" | "sms"; code: string }
  | { action: "device"; trust: boolean };
