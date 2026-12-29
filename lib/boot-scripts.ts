// Inline scripts for <head>: they apply a saved theme and density before the first paint. They must stay outside
// 'use client' files: the server renders a client export as a stub that throws in the browser.

export const THEME_STORAGE_KEY = 'bag-protocol:theme';
export const DENSITY_STORAGE_KEY = 'bag-protocol:density';

export const THEME_BOOT_SCRIPT = `try{if(localStorage.getItem('${THEME_STORAGE_KEY}')==='light'){document.documentElement.dataset.theme='light'}}catch(e){}`;
export const DENSITY_BOOT_SCRIPT = `try{var d=localStorage.getItem('${DENSITY_STORAGE_KEY}');if(d==='100'||d==='80'||d==='67'){document.documentElement.dataset.density=d}}catch(e){}`;
