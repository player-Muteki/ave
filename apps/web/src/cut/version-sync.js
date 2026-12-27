// Local non-destructive edit history is scoped to the native project, candidate and source.
export function connectVersions(session,project,branch) {
  const key=JSON.stringify(["ave.cut.v4",project,branch,session.clip.id]);
  const source=session.clip.sha256??session.clip.url;
  if(!session.restored){
    session.restored=true;
    try{
      const saved=JSON.parse(localStorage.getItem(key));
      if(saved && (saved.source===source||saved.source===session.clip.url)){
        const {history,cursor,versions,active}=saved;
        if(active>=0) history[cursor]=versions[active];
        session.set({history,cursor,versions});
      }
    }catch{session.set({warning:"无法读取本机剪辑历史"})}
  }
  let prev;
  return session.subscribe(()=>{
    const {history,cursor,versions}=session.read();
    if(prev && prev.history===history && prev.cursor===cursor && prev.versions===versions)return;
    prev={history,cursor,versions};
    try {
      localStorage.setItem(key,JSON.stringify({...prev,active:versions.indexOf(history[cursor]),source}));
    } catch { session.set({warning:"本机剪辑历史未保存，请检查存储空间"}) }
  });
}
