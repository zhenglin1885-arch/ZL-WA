/* eslint-disable no-await-in-loop -- Drive the real packaged renderer and host IPC in an empty disposable profile. */
import assert from 'node:assert/strict';

export async function verifyGroupPresets(evaluate) {
  assert.equal(await evaluate('window.ferdium.stores.services.all.length'), 0);
  const waitFor = async expression => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await new Promise(resolve => {
        setTimeout(resolve, 100);
      });
    }
    throw new Error('Packaged group preset interface was not ready');
  };
  await waitFor('Boolean(document.querySelector(".account-tools-rail"))');
  for (const label of ['群发', '回复']) {
    await evaluate(
      `(()=>{[...document.querySelectorAll('.account-tools-rail button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}).click();return true})()`,
    );
    await waitFor('Boolean(document.querySelector(".account-tools-dialog"))');
    if (label === '群发') {
      await waitFor('Boolean(document.querySelector(".bulk-history"))');
      await evaluate(
        'document.querySelector(".bulk-dialog__header-actions button").click();true',
      );
    }
    await waitFor(
      'document.querySelectorAll(".zl-group-presets button").length===3',
    );
    assert.deepEqual(
      await evaluate(
        'Array.from(document.querySelectorAll(".zl-group-presets button"),b=>({text:b.textContent,disabled:b.disabled,pressed:b.getAttribute("aria-pressed")}))',
      ),
      [
        { text: 'A方案', disabled: true, pressed: 'false' },
        { text: 'B方案', disabled: true, pressed: 'false' },
        { text: 'C方案', disabled: true, pressed: 'false' },
      ],
    );
    assert.equal(
      await evaluate(
        'Boolean(document.querySelector(".zl-group-selection-toolbar .tools-check"))',
      ),
      true,
    );
    await evaluate(
      'document.querySelector(".bulk-dialog__close-icon").click();true',
    );
    await waitFor('!document.querySelector(".account-tools-dialog")');
  }
  const report = await evaluate(`(async()=>{
    const ipc=require('electron').ipcRenderer;
    const read=mode=>ipc.invoke('account-tools-group-presets',mode);
    const a={accountId:'preset-check-a',ownerId:'111111@c.us'};
    const b={accountId:'preset-check-b',ownerId:'222222@lid'};
    const write=(mode,slot,owner,groups)=>ipc.invoke('account-tools-group-presets',mode,{slot,accounts:[{...owner,groups}]});
    const check=(ok,message)=>{if(!ok)throw Error(message)};
    for(const mode of ['bulk','reply'])check((await read(mode)).accounts.length===0,'Profile is not disposable');
    try {
      await write('bulk','A',a,['10001@g.us']);
      await write('bulk','B',a,['10002@g.us']);
      await write('bulk','A',b,['20001@g.us']);
      await write('reply','A',a,['30001@g.us']);
      await write('bulk','C',a,['10003@g.us']);
      await write('reply','C',a,['30003@g.us']);
      const bulk=await read('bulk'),reply=await read('reply');
      check(bulk.accounts.length===2&&bulk.accounts[0].A[0]==='10001@g.us'&&bulk.accounts[0].B[0]==='10002@g.us'&&bulk.accounts[1].A[0]==='20001@g.us','Slots or accounts overwritten');
      check(reply.accounts.length===1&&reply.accounts[0].A[0]==='30001@g.us','Modes not isolated');
      check(bulk.accounts[0].C[0]==='10003@g.us'&&reply.accounts[0].C[0]==='30003@g.us','C not isolated');
      const before=JSON.stringify(bulk);let rejected=false;
      try{await write('bulk','A',a,['10001@c.us'])}catch{rejected=true}
      check(rejected&&JSON.stringify(await read('bulk'))===before,'Invalid patch replaced stored groups');
      await write('bulk','A',a,[]);
      const cleared=await read('bulk');
      check(cleared.accounts[0].A.length===0&&cleared.accounts[0].B[0]==='10002@g.us'&&cleared.accounts[1].A[0]==='20001@g.us','Clear affected another owner or slot');
      check((await read('reply')).accounts[0].A[0]==='30001@g.us','Clear affected reply mode');
      const fs=require('node:fs'),path=require('node:path'),app=require('@electron/remote').app;
      const stored=JSON.parse(fs.readFileSync(path.join(app.getPath('userData'),'account-tools.json'),'utf8')).groupPresets;
      check(stored.bulk.accounts[0].C[0]==='10003@g.us'&&stored.reply.accounts[0].C[0]==='30003@g.us'&&stored.bulk.accounts[0].B[0]==='10002@g.us'&&stored.reply.accounts[0].A[0]==='30001@g.us','Records were not written to disk');
      return {nativeHostPersistence:true,accountIsolation:true,modeIsolation:true,slotIsolation:true,clearScoped:true,invalidInputRejected:true};
    } finally {
      for(const mode of ['bulk','reply'])for(const owner of [a,b])for(const slot of ['A','B','C'])await write(mode,slot,owner,[]);
    }
  })()`);
  assert(report && Object.values(report).every(Boolean));
  return {
    ...report,
    packagedButtonsVerified: true,
    noAccountButtonsDisabled: true,
    noRealMessagesSent: true,
  };
}
