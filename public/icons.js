globalThis.FatropayIcon=name=>{
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),use=document.createElementNS('http://www.w3.org/2000/svg','use');
 svg.setAttribute('class','ui-icon');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
 use.setAttribute('href','/icons.svg#'+name);svg.append(use);return svg;
};
