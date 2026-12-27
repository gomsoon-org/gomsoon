/** Only count complete taps; holding Shift to type must not open search. */
export function watchDoubleShift(open:()=>void){
  let down=false, last=-Infinity;
  const reset=()=>{down=false;last=-Infinity};
  const start=(e:KeyboardEvent)=>{
    if(e.key!=="Shift"||e.altKey||e.metaKey||e.ctrlKey||e.isComposing||e.repeat||down){reset();return}
    down=true;
  };
  const end=(e:KeyboardEvent)=>{
    if(!down||e.key!=="Shift"){reset();return}
    down=false;
    if(e.timeStamp-last<375){reset();open()}
    else last=e.timeStamp;
  };
  window.addEventListener("keydown",start,true);
  window.addEventListener("keyup",end,true);
  window.addEventListener("pointerdown",reset,true);
  window.addEventListener("blur",reset);
  return ()=>{
    window.removeEventListener("keydown",start,true);
    window.removeEventListener("keyup",end,true);
    window.removeEventListener("pointerdown",reset,true);
    window.removeEventListener("blur",reset);
  };
}
