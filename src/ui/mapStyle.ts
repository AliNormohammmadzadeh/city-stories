import type { Map as MlMap } from 'maplibre-gl';

/** Base style: OpenFreeMap Positron (free, no key). Restyled below into a warm "old town" look. */
export const BASE_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

/**
 * Used when the map tiles can't be loaded (no data connection, blocked host).
 * The route, stops, your position and the stories all keep working; only the
 * street map underneath is missing.
 */
export const OFFLINE_STYLE: import('maplibre-gl').StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#efe9df' } }],
};

export const palette = {
  ground: '#f2ede4',
  residential: '#ece5d9',
  park: '#dbe3c9',
  water: '#a8c6d4',
  building: '#e2d5c2',
  buildingTop: '#ebe0cf',
  road: '#ffffff',
  roadCasing: '#ddd2c2',
  path: '#fbf8f2',
  label: '#6b5f50',
  accent: '#b8432f', // Römer sandstone red
  visited: '#5b6470',
  walker: '#1a73e8',
};

/** Applies our palette and adds 3D buildings. Safe if the base style changes: missing layers are skipped. */
export function applyCityTheme(map: MlMap): void {
  const set = (id: string, prop: string, value: unknown) => {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
  };
  set('background', 'background-color', palette.ground);
  set('landuse_residential', 'fill-color', palette.residential);
  set('park', 'fill-color', palette.park);
  set('landcover_wood', 'fill-color', palette.park);
  set('water', 'fill-color', palette.water);
  set('waterway', 'line-color', palette.water);
  for (const id of ['highway_minor', 'highway_major_inner', 'highway_major_subtle', 'highway_motorway_inner']) {
    set(id, 'line-color', palette.road);
  }
  set('highway_major_casing', 'line-color', palette.roadCasing);
  set('highway_path', 'line-color', palette.path);
  for (const l of map.getStyle().layers ?? []) {
    if (l.type === 'symbol' && map.getLayer(l.id)) {
      map.setPaintProperty(l.id, 'text-color', palette.label);
    }
  }

  // Replace flat buildings with soft 3D extrusions (visible when the map is tilted).
  if (map.getLayer('building')) map.setLayoutProperty('building', 'visibility', 'none');
  const firstSymbol = map.getStyle().layers?.find((l) => l.type === 'symbol')?.id;
  if (!map.getLayer('building-3d') && map.getSource('openmaptiles')) {
    map.addLayer(
      {
        id: 'building-3d',
        type: 'fill-extrusion',
        source: 'openmaptiles',
        'source-layer': 'building',
        minzoom: 15,
        paint: {
          'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, palette.building, 40, palette.buildingTop],
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': 0.72,
        },
      },
      firstSymbol,
    );
  }
}
