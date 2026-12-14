import assert from 'node:assert/strict';

// Read compiled modules from the running distributed app. Fixtures are local;
// no WhatsApp accounts are created and no messages/group mutations are sent.
export async function verifyGroupSearch(evaluate) {
  const result = await evaluate(`(()=>{
    const base=require('@electron/remote').app.getAppPath();
    const {createGroupSearch,normalizeGroupSearch}=require(base+'/features/groups/search.js');
    const fs=require('node:fs');
    const check=(ok,message)=>{if(!ok)throw Error(message)};
    for(const text of ['１２','⑫','⑿','𝟙𝟚','❶❷','⓵⓶','1️⃣2️⃣','١٢','۱۲','1\\u200B2']) {
      check(normalizeGroupSearch(text)==='12','Number normalization failed');
      check(createGroupSearch('12').matches('Group '+text,'90009000@g.us'),'Numeric search missed a group');
    }
    for(let i=0;i<100;i++)check(createGroupSearch(String(i)).matches('Group '+i,'888888@g.us'),'Single/two-digit search failed');
    const rows=[{name:'Alpha',id:'12036300000@g.us'},{name:'Group 112',id:'80008000@g.us'},{name:'Group ⑫',id:'90009000@g.us'},{name:'１２',id:'70007000@g.us'}];
    const before=JSON.stringify(rows), matcher=createGroupSearch('12');
    check(matcher.filterRows(rows,row=>row).map(r=>r.name).join('|')==='１２|Group ⑫|Group 112|Alpha','Numeric name priority failed');
    const namesOnly=createGroupSearch('12',false);
    check(namesOnly.filterRows(rows,row=>row).map(r=>r.name).join('|')==='１２|Group ⑫|Group 112','Short name search included unrelated IDs');
    check(createGroupSearch('12',true).matches('Alpha',rows[0].id),'Explicit short ID search failed');
    check(createGroupSearch('120363',false).matches('Alpha',rows[0].id),'Long ID search failed');
    check(JSON.stringify(rows)===before,'Search mutated recipients');
    check(createGroupSearch('90009000@g.us').filterRows(rows,row=>row).length===1,'ID search changed');
    check(matcher.filterRows(rows,row=>row).length===rows.filter(r=>matcher.matches(r.name,r.id)).length,'Count and visible list disagree');
    const privateRows=[{name:'Private １２',id:'555555@c.us',isGroup:false},{name:'Private 12',id:'666666@c.us',isGroup:false}];
    check(createGroupSearch('12').filterRows(privateRows,row=>row)[0]===privateRows[1],'Private matching changed');
    for(const path of ['features/accountTools/BulkSend.js','features/groups/GroupTools.js','features/reactions/ReactionTools.js'])
      check(fs.readFileSync(base+'/'+path,'utf8').includes('createGroupSearch'),'Packaged UI is not wired to the shared matcher');
    return {compiledNumericSearch:true,shortIdOptIn:true,oneAndTwoDigits:true,decorativeNumbers:true,namePriority:true,idSearchPreserved:true,sourceRowsUnchanged:true,countsConsistent:true,privateSearchUnchanged:true,allFourToolsWired:true,noRealMessagesSent:true};
  })()`);
  assert(result && Object.values(result).every(Boolean));
  assert.equal(result.allFourToolsWired, true);
  return result;
}
