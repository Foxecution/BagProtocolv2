// Inline scripts for <head>, run before the first paint. Not in the 'use client' files that use the same keys: the server
// layout reads these strings, and from a client file it gets a stand-in function instead, which broke both scripts.

export const THEME_STORAGE_KEY = 'bag-protocol:theme';
export const DENSITY_STORAGE_KEY = 'bag-protocol:density';

/** Applies a saved light theme, so a light-theme visitor never sees a flash of the dark page. */
export const THEME_BOOT_SCRIPT = `try{if(localStorage.getItem('${THEME_STORAGE_KEY}')==='light'){document.documentElement.dataset.theme='light'}}catch(e){}`;

/** Applies a saved density. */
export const DENSITY_BOOT_SCRIPT = `try{var d=localStorage.getItem('${DENSITY_STORAGE_KEY}');if(d==='100'||d==='80'||d==='67'){document.documentElement.dataset.density=d}}catch(e){}`;
