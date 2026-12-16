import type { components } from "../../../api/schema";

type Schema=components["schemas"];
export type Follow=Schema["Follow"];
export type Card=Schema["Card"];
export type Report=Schema["Report"];
export type Inbox=Schema["Inbox"];
export type History=Schema["History"];
export type Settings=Schema["BindingSettings"];
export const defaults:Required<Schema["Policy"]>={include:[],exclude:[],digests:["09:00","18:00"],hours:[24],urgent:false,qq:true,instant:false,eligibleOnly:false};
