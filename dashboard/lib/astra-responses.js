'use strict';

const ASTRA = Object.freeze({enabled:true,baseUrl:'https://responses.example.invalid/v1',
  model:'your-responses-model', protocol:'responses'});
const ASTRA_HOST = new URL(ASTRA.baseUrl).host;
const isAstra = p => p?.baseUrl===ASTRA.baseUrl && p.model===ASTRA.model && p.protocol===ASTRA.protocol;
const isAstraIdentity = p => p?.host===ASTRA_HOST && p.model===ASTRA.model && p.protocol===ASTRA.protocol;

// Only a completed, single assistant answer may reach the domain validators.
// A reasoning summary, tool call or refusal is never an answer or an instruction.
function completedText(envelope) {
  if (envelope?.status!=='completed' || envelope.error || envelope.incomplete_details ||
      !Array.isArray(envelope.output)) return null;
  const parts=envelope.output.filter(x=>x?.type!=='reasoning');
  const answer=parts[0];
  if (parts.length!==1 || answer?.type!=='message' || answer.role!=='assistant' ||
      answer.status!=='completed' || !Array.isArray(answer.content) || !answer.content.length ||
      answer.tool_calls || answer.function_call || answer.refusal ||
      !answer.content.every(x=>x?.type==='output_text' && typeof x.text==='string')) return null;
  return answer.content.map(x=>x.text).join('').trim() || null;
}
function requestBody(instructions,input,maxTokens) {
  return {model:ASTRA.model,instructions,input,store:false,stream:false,max_output_tokens:maxTokens,reasoning:{effort:'low'}};
}
function endpointConfigured(){
  const url=new URL(ASTRA.baseUrl);
  return url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash &&
    !url.hostname.endsWith('.invalid') && ASTRA.model!=='your-responses-model';
}
module.exports={endpointConfigured,ASTRA,ASTRA_HOST,isAstra,isAstraIdentity,completedText,requestBody};
