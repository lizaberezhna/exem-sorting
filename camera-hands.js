// Camera images are processed locally, within the actual immersive AR session.
// The WebXR texture is read-only and is sampled only during its XR frame.
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/';
let scriptPromise;
function loadHands() {
    if (window.Hands) return Promise.resolve(window.Hands);
    if (!scriptPromise) scriptPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = CDN + 'hands.js';
        script.onload = () => window.Hands ? resolve(window.Hands) : reject(new Error('MediaPipe не завантажено'));
        script.onerror = () => reject(new Error('Не вдалося завантажити MediaPipe'));
        document.head.appendChild(script);
    }).catch(error => { scriptPromise = null; throw error; });
    return scriptPromise;
}

// WebGL2: sample the camera texture into a small RGBA framebuffer. Do not
// attach or alter the browser-owned XR camera texture or the XR framebuffer.
class CameraReader {
    constructor(gl) { this.gl = gl; }
    read(texture, width, height) {
        const g = this.gl;
        if (!g.createVertexArray) throw new Error('Потрібен WebGL 2');
        const scale = Math.min(1, 640 / Math.max(width, height));
        const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
        const flags = [g.BLEND,g.DEPTH_TEST,g.CULL_FACE,g.SCISSOR_TEST,g.STENCIL_TEST,g.RASTERIZER_DISCARD];
        const old = {draw:g.getParameter(g.DRAW_FRAMEBUFFER_BINDING),read:g.getParameter(g.READ_FRAMEBUFFER_BINDING),
            program:g.getParameter(g.CURRENT_PROGRAM),vao:g.getParameter(g.VERTEX_ARRAY_BINDING),
            viewport:g.getParameter(g.VIEWPORT),active:g.getParameter(g.ACTIVE_TEXTURE),
            mask:g.getParameter(g.COLOR_WRITEMASK),flags:flags.map(f=>g.isEnabled(f)),
            pack:g.getParameter(g.PIXEL_PACK_BUFFER_BINDING),alignment:g.getParameter(g.PACK_ALIGNMENT)};
        g.activeTexture(g.TEXTURE0);
        old.texture = g.getParameter(g.TEXTURE_BINDING_2D);
        old.sampler = g.getParameter(g.SAMPLER_BINDING);
        try {
            if (!this.program) {
                const compile = (type, source) => {
                    const shader = g.createShader(type); g.shaderSource(shader,source); g.compileShader(shader);
                    if (!g.getShaderParameter(shader,g.COMPILE_STATUS)) { const msg=g.getShaderInfoLog(shader); g.deleteShader(shader); throw new Error(msg); }
                    return shader;
                };
                const vs=compile(g.VERTEX_SHADER,`#version 300 es
                out vec2 uv; void main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
                uv=vec2(p.x,1.0-p.y);gl_Position=vec4(p*2.0-1.0,0.0,1.0);}`);
                const fs=compile(g.FRAGMENT_SHADER,`#version 300 es
                precision mediump float; uniform sampler2D cameraImage; in vec2 uv; out vec4 color;
                void main(){color=vec4(texture(cameraImage,uv).rgb,1.0);}`);
                this.program=g.createProgram();g.attachShader(this.program,vs);g.attachShader(this.program,fs);g.linkProgram(this.program);
                g.deleteShader(vs);g.deleteShader(fs);
                if(!g.getProgramParameter(this.program,g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(this.program));
                this.uniform=g.getUniformLocation(this.program,'cameraImage');
                this.vao=g.createVertexArray();this.fbo=g.createFramebuffer();this.target=g.createTexture();
                this.canvas=document.createElement('canvas');this.ctx=this.canvas.getContext('2d');
            }
            g.bindFramebuffer(g.FRAMEBUFFER,this.fbo);
            if(w!==this.w||h!==this.h){
                g.bindTexture(g.TEXTURE_2D,this.target);g.texImage2D(g.TEXTURE_2D,0,g.RGBA8,w,h,0,g.RGBA,g.UNSIGNED_BYTE,null);
                g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.LINEAR);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.LINEAR);
                g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,this.target,0);
                if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE) throw new Error('Кадр камери недоступний');
                this.w=w;this.h=h;this.canvas.width=w;this.canvas.height=h;this.pixels=new Uint8Array(w*h*4);this.image=this.ctx.createImageData(w,h);
            }
            flags.forEach(f=>g.disable(f));g.colorMask(true,true,true,true);g.viewport(0,0,w,h);
            g.bindVertexArray(this.vao);g.useProgram(this.program);g.bindSampler(0,null);g.bindTexture(g.TEXTURE_2D,texture);g.uniform1i(this.uniform,0);
            g.drawArrays(g.TRIANGLES,0,3);g.bindBuffer(g.PIXEL_PACK_BUFFER,null);g.pixelStorei(g.PACK_ALIGNMENT,1);
            g.readPixels(0,0,w,h,g.RGBA,g.UNSIGNED_BYTE,this.pixels);
            this.image.data.set(this.pixels);this.ctx.putImageData(this.image,0,0);return this.canvas;
        } finally {
            g.bindFramebuffer(g.DRAW_FRAMEBUFFER,old.draw);g.bindFramebuffer(g.READ_FRAMEBUFFER,old.read);
            g.useProgram(old.program);g.bindVertexArray(old.vao);g.viewport(...old.viewport);g.colorMask(...old.mask);
            flags.forEach((f,i)=>old.flags[i]?g.enable(f):g.disable(f));
            g.bindBuffer(g.PIXEL_PACK_BUFFER,old.pack);g.pixelStorei(g.PACK_ALIGNMENT,old.alignment);
            g.bindTexture(g.TEXTURE_2D,old.texture);g.bindSampler(0,old.sampler);g.activeTexture(old.active);
        }
    }
    dispose(){const g=this.gl; if(this.program)g.deleteProgram(this.program);if(this.vao)g.deleteVertexArray(this.vao);if(this.fbo)g.deleteFramebuffer(this.fbo);if(this.target)g.deleteTexture(this.target);}
}
export class CameraHands {
    constructor(session, gl, onResult, onStatus) {
        this.session=session;this.gl=gl;this.onResult=onResult;this.onStatus=onStatus;
        this.last=-Infinity;this.busy=false;this.closed=false;this.ready=false;this.failed=false;this.missing=0;
    }
    async init(){
        try{
            if(!window.XRWebGLBinding || !this.gl.createVertexArray)throw new Error('Raw Camera Access / WebGL 2 недоступні');
            this.binding=new XRWebGLBinding(this.session,this.gl);this.reader=new CameraReader(this.gl);
            const Hands=await loadHands();if(this.closed)return;
            this.hands=new Hands({locateFile:file=>CDN+file});
            this.hands.setOptions({maxNumHands:1,modelComplexity:0,minDetectionConfidence:0.5,minTrackingConfidence:0.5});
            this.hands.onResults(results=>{
                if(this.closed || !this.pending)return;
                const points=results.multiHandLandmarks?.[0]||null;
                const meta=this.pending;
                meta.latency=performance.now()-meta.time;
                this.onResult(points,meta);
                this.preview(points,meta);
            });
            await this.hands.initialize();if(this.closed)return;this.ready=true;this.onStatus('ready');
        }catch(error){if(!this.closed){this.failed=true;this.onStatus('error',error.message);}}
    }
    update(frame,ref,generation,time){
        if(this.closed||!this.ready||this.failed||this.busy||time-this.last<65)return;
        this.last=time;
        const view=frame.getViewerPose(ref)?.views.find(v=>v.camera);
        if(!view){if(++this.missing===15){this.onStatus('error','Браузер не надає кадри AR-камери');}return;}
        if(this.missing>=15)this.onStatus('ready');this.missing=0;
        try{
            const texture=this.binding.getCameraImage(view.camera);if(!texture)throw new Error('Немає кадру камери');
            const image=this.reader.read(texture,view.camera.width,view.camera.height);
            this.pending={image,projection:Array.from(view.projectionMatrix),world:Array.from(view.transform.matrix),generation,time:performance.now(),aspect:image.width/image.height};
            this.busy=true;
            Promise.resolve(this.hands.send({image})).catch(error=>{if(!this.closed){this.failed=true;this.onStatus('error',error.message);}}).finally(()=>{this.busy=false;this.pending=null;});
        }catch(error){this.failed=true;this.onStatus('error',error.message);}
    }
    preview(points,meta){
        const canvas=document.getElementById('hand-preview');
        const details=document.getElementById('hand-debug');
        if(!canvas || !details?.open || !document.getElementById('more')?.open)return;
        const w=320,h=Math.max(1,Math.round(w/meta.aspect));
        if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
        const ctx=canvas.getContext('2d');
        ctx.drawImage(meta.image,0,0,w,h);
        if(!points)return;
        ctx.strokeStyle='#50ffab';ctx.lineWidth=2;
        for(const chain of [[0,1,2,3,4],[0,5,6,7,8],[5,9,10,11,12],[9,13,14,15,16],[13,17,18,19,20],[17,0]]){
            ctx.beginPath();chain.forEach((i,j)=>{const p=points[i];if(j===0)ctx.moveTo(p.x*w,p.y*h);else ctx.lineTo(p.x*w,p.y*h);});ctx.stroke();
        }
        points.forEach((p,i)=>{ctx.fillStyle=i===4||i===8?'#ffcc44':'#50ffab';ctx.beginPath();ctx.arc(p.x*w,p.y*h,i===4||i===8?4:2,0,2*Math.PI);ctx.fill();});
    }
    close(){this.closed=true;this.ready=false;this.reader?.dispose();if(this.hands){const hands=this.hands;const finish=()=>Promise.resolve(hands.close()).catch(()=>{});if(this.busy)setTimeout(finish,1000);else finish();}}
}
