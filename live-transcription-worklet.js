// Capture only. No model, network, filesystem or playback on the audio thread.
class SpeechLabLiveCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    if(sampleRate!==16000) throw new Error("Speech Lab requires a 16000 Hz capture context");
    this.sink=null; this.running=false; this.startSample=0;
    this.block=new Float32Array(16000); this.used=0; this.ended=false;
    this.port.onmessage=({data})=>{
      if(data.type==="connect") this.sink=data.port;
      else if(data.type==="start"&&!this.ended) this.running=true;
      else if(data.type==="flush"&&!this.ended) {
        this.running=false; this.ended=true; this.emitBlock();
        this.sink?.postMessage({type:"end",samples:this.startSample});
      }
    };
  }
  emitBlock() {
    if(!this.used||!this.sink) return;
    const data=this.used===this.block.length?this.block:this.block.slice(0,this.used);
    const start=this.startSample;
    this.startSample+=data.length; this.used=0; this.block=new Float32Array(16000);
    this.sink.postMessage({type:"block",start,buffer:data.buffer},[data.buffer]);
  }
  process(inputs,outputs) {
    const out=outputs[0]?.[0];
    if(out) out.fill(0);
    if(!this.running||!this.sink||!out) return true;
    const input=inputs[0]?.[0];
    for(let i=0;i<out.length;i++){
      this.block[this.used++]=input?.[i]||0;
      if(this.used===this.block.length) this.emitBlock();
      if(this.startSample+this.used>=16000*90*60){
        this.running=false; this.ended=true; this.emitBlock();
        this.sink.postMessage({type:"end",samples:this.startSample,limit:true}); break;
      }
    }
    return true;
  }
}
registerProcessor("speechlab-live-capture",SpeechLabLiveCapture);
