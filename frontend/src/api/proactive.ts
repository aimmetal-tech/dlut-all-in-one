import { siteFetch } from "../lib/site/navigation.ts";
import { decode, json } from "./response.ts";

type Input = Record<string,unknown>;
type Operation = [string,string,Input?];

function operation(input:Input):Operation {
  const {action,id,...body} = input;
  const key=encodeURIComponent(String(id));
  switch(action) {
    case "search":return ["signals","POST",body];
    case "school":return ["preferences/school","PUT",body];
    case "learning":return ["preferences/learning","PUT",body];
    case "suggestion":return ["suggestions/responses","POST",body];
    case "preferences":return ["preferences","PUT",body];
    case "clear":return ["memory","DELETE",body];
    case "outcome":return ["inbox/"+key+"/outcomes","POST",body];
    case "unmute":return ["muted/"+key,"DELETE"];
    case "pause":return ["follows/"+key,"PATCH",body];
    case "remove":return ["follows/"+key,"DELETE"];
    case "follow":return id ? ["follows/"+key,"PUT",body] : ["follows","POST",body];
    case "enabled":return ["bindings/qq","PATCH",body];
    case "unlink":return ["bindings/qq","DELETE"];
    case "bind":return ["bindings/qq","POST",body];
    default:throw new Error("未知操作");
  }
}

export async function proactive<T>(input?:Input,signal?:AbortSignal,resource="inbox") {
  const base="/api/v1/proactive/";
  if (input) {
    const [path,method,body]=operation(input);
    const result=await decode<T>(await siteFetch(base+path,json(method,body,signal)));
    if (!result.ok || path==="bindings/qq" || path==="signals") return result;
  }
  return decode<T>(await siteFetch(base+resource,{signal,cache:"no-store"}));
}

export async function administration<T>(query:string,signal?:AbortSignal,input?:Input) {
  const base="/api/v1/admin/proactive/";
  if (input) {
    const {action,id,rule,version,...body}=input;
    const retry=action==="retryExtraction";
    const path=retry ? "extractions/"+version+"/retry" : action==="mode" ?
      "rules/"+encodeURIComponent(String(rule)) : "reviews/"+id;
    const written=await decode<T>(await siteFetch(base+path,json(retry?"POST":"PUT",retry?undefined:body,signal)));
    if (!written.ok) return written;
  }
  return decode<T>(await siteFetch(base+"metrics?"+query,{signal,cache:"no-store"}));
}
