// Capture only. No model, network, filesystem or playback on the audio thread.
class SpeechLabLiveCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    if(sampleRate!==16000)throw new Error("Capture context must be 16000 Hz");
    this.sink=null; this.running=false; this.startSample=0;
    this.pending=0;
    this.block=new Float32Array(16000); this.used=0;
    this.port.onmessage=({data})=>{
      if(data.type==="connect") {this.sink=data.port;this.sink.onmessage=({data})=>{if(data.type==='ack')this.pending=Math.max(0,this.pending-1);};this.sink.start();}
      else if(data.type==="start") { this.startSample=data.start||0; this.running=true; }
      else if(data.type==="pause") { this.running=false; this.emitBlock(); }
      else if(data.type==="resume") this.running=true;
      else if(data.type==="flush") {
        if(this.ended)return;
        this.ended=true;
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
    this.pending++;
    if(this.pending>=10){this.running=false;this.sink.postMessage({type:'backpressure'});}
  }
  process(inputs,outputs) {
    const out=outputs[0]?.[0];
    if(out) out.fill(0);
    if(!this.running||!this.sink||!out) return true;
    const channels=inputs[0]||[];
    for(let i=0;i<out.length;i++){
      let value=0;
      for(const channel of channels)value+=channel[i]||0;
      this.block[this.used++]=channels.length?value/channels.length:0;
      if(this.used===this.block.length) this.emitBlock();
    }
    return true;
  }
}
registerProcessor("speechlab-live-capture",SpeechLabLiveCapture);
