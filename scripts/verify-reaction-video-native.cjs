module.exports = async function verifyReactionVideo(base, clips) {
  const req = process
    .getBuiltinModule('module')
    .createRequire(process.execPath);
  const { BrowserWindow, session } = req('electron');
  const { prepareReactionVideo } = req(`${base}/features/reactions/video.js`);
  const partition = `zl-video-match-${Date.now()}`;
  const isolated = session.fromPartition(partition);
  await isolated.protocol.handle(
    'https',
    () =>
      new Response('<!doctype html><meta charset="utf-8">', {
        headers: { 'Content-Type': 'text/html' },
      }),
  );
  const win = new BrowserWindow({
    show: false,
    webPreferences: { partition, backgroundThrottling: false },
  });
  try {
    await win.loadURL('https://web.whatsapp.com/');
    return await win.webContents.executeJavaScript(`(async()=>{
      const prepare=${prepareReactionVideo.toString()};
      const clips=${JSON.stringify(clips)};
      const blob=name=>new Blob([Uint8Array.from(atob(clips[name]),c=>c.charCodeAt(0))],{type:'video/webm'});
      const ref=await prepare(blob('reference'));
      const same=await prepare(blob('reference'),ref);
      const resized=await prepare(blob('resized'),ref);
      const mp4=await prepare(blob('mp4'),ref);
      const different=await prepare(blob('different'),ref);
      const duration=await prepare(blob('reference'),{...ref,duration:ref.duration+1});
      let invalid=false;try{await prepare(new Blob(['not a video'],{type:'video/mp4'}))}catch{invalid=true}
      if(!same.matches||!resized.matches||!mp4.matches||different.matches||duration.matches||!invalid)throw Error('Video matching assertions failed: '+JSON.stringify({same:same.matches,resized:resized.matches,different:different.matches,duration:duration.matches,invalid,shape:[ref.width,ref.height,same.width,same.height],durations:[ref.duration,same.duration],refSamples:ref.frames.map(f=>f.slice(0,6)),sameSamples:same.frames.map(f=>f.slice(0,6))}));
      return {threeFrames:ref.frames.length===3,sameVideoMatched:true,resizedVideoMatched:true,mp4VideoMatched:true,sameCoverDifferentMiddleRejected:true,durationMismatchRejected:true,invalidVideoRejected:true,previewIsJpeg:ref.preview.startsWith('data:image/jpeg;base64,'),noRealMessagesSent:true};
    })()`);
  } finally {
    win.destroy();
    await isolated.protocol.unhandle('https');
  }
};
