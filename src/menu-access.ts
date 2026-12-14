export type MenuAccess={voice:boolean;zap:boolean;video:boolean};
export const allMenus:MenuAccess={voice:true,zap:true,video:true};
export type MenuPage='voices'|'generate'|'zap'|'prepare'|'video'|'talking'|'videos';
// Presentation preferences only: the feature APIs keep their existing behavior.
export function visibleMenuPages(access:MenuAccess):MenuPage[] {
  return [
    ...(access.voice?['voices','generate'] as const:[]),
    ...(access.zap?['zap'] as const:[]),
    ...(access.video?['prepare','video','talking','videos'] as const:[]),
  ];
}
