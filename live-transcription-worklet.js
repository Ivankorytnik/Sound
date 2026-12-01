// Capture only. No model, network, filesystem or playback on the audio thread.
class SpeechLabLiveCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sink=null; this.running=false; this.startSample=0;
    this.block=new Float32Array(16000); this.used=0;
    this.port.onmessage=({data})=>{
      if(data.type==="connect") this.sink=data.port;
      else if(data.type==="start") this.running=true;
      else if(data.type==="flush") {
        this.running=false; this.emitBlock();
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
    }
    return true;
  }
}
registerProcessor("speechlab-live-capture",SpeechLabLiveCapture);
