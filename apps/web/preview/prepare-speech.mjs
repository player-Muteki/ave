// Optional offline Chinese transcription for the Vite preview.
import {homedir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";
import {mkdir,writeFile,readFile} from "node:fs/promises";
const files={
  "config.json":"2b2e4e519084e0ea028b19b153f95202735a971870d6844aa26e559edd292e94",
  "generation_config.json":"68ac791fcb4999461a313472125042934656240ba1cba7d1c2627fcbb19ac24c",
  "preprocessor_config.json":"a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d",
  "tokenizer.json":"27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566",
  "tokenizer_config.json":"2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce",
  "onnx/decoder_model_merged_quantized.onnx":"6c0c125986b007d2e3734bec84c18bda0152071b90b87fadac6d7764499927a0",
  "onnx/encoder_model_quantized.onnx":"fd9d995b9dcb0520f0dbf6cf68651af639fc385f594d9d876e69ca2802dc438e",
};
const root=process.argv.includes("--desktop") ? pathToFileURL(join(process.env.AVE_HOME || join(homedir(),".ave"),"speech/models/Xenova/whisper-tiny/")) : new URL("./.local-models/Xenova/whisper-tiny/",import.meta.url);
await mkdir(new URL("onnx/",root),{recursive:true});
const hash=data=>createHash("sha256").update(data).digest("hex");
for(const [name,expected] of Object.entries(files)){
  const path=new URL(name,root);
  const existing=await readFile(path).catch(()=>null);
  if(existing && hash(existing)===expected)continue;
  const local=await readFile(new URL("./.local-models/Xenova/whisper-tiny/"+name,import.meta.url)).catch(()=>null);
  if(local && hash(local)===expected){await writeFile(path,local);continue;}
  const response=await fetch("https://huggingface.co/Xenova/whisper-tiny/resolve/main/"+name);
  if(!response.ok)throw Error(name+" HTTP "+response.status);
  const data=Buffer.from(await response.arrayBuffer());
  if(hash(data)!==expected)throw Error(name+" 校验失败");
  await writeFile(path,data);
}
