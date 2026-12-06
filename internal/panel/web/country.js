const names=new Intl.DisplayNames(["zh-CN"],{type:"region"});
export const region=k=>/^[A-Z]{2}$/.test(k||"")?names.of(k):"未知地区";
export const flag=k=>/^[A-Z]{2}$/.test(k||"")?String.fromCodePoint(...[...k].map(c=>127397+c.charCodeAt(0))):"";
