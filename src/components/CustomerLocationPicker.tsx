import { useEffect, useState } from 'react';
import {
  APIProvider,
  APILoadingStatus,
  AdvancedMarker,
  Map as GoogleMap,
  Pin,
  useApiLoadingStatus,
  useMap,
  type MapMouseEvent,
} from '@vis.gl/react-google-maps';
import { ExternalLink, LocateFixed, MapPin, RotateCcw } from 'lucide-react';

const MAPS_API_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
const DEFAULT_CENTER = { lat: -27.3306, lng: -55.8667 };

export interface CustomerLocationValue {
  locationUrl: string;
  locationLat?: number;
  locationLng?: number;
}

interface CustomerLocationPickerProps {
  locationUrl: string;
  locationLat?: number;
  locationLng?: number;
  quotaExceeded?: boolean;
  compact?: boolean;
  onChange: (next: CustomerLocationValue) => void;
}

function roundCoord(value: number): number {
  return Number(value.toFixed(6));
}

export function buildGoogleMapsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps?q=${roundCoord(lat)},${roundCoord(lng)}`;
}

export function extractCoordsFromMapsUrl(
  rawUrl: string
): { lat: number; lng: number } | null {
  const url = rawUrl.trim();
  if (!url) return null;
  const match =
    url.match(/[?&](?:q|ll|destination)=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/i) ||
    url.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat: roundCoord(lat), lng: roundCoord(lng) };
}

function MapCameraSync({
  coords,
}: {
  coords: { lat: number; lng: number } | null;
}) {
  const map = useMap();

  useEffect(() => {
    if (!map || !coords) return;
    map.panTo(coords);
    const currentZoom = map.getZoom() ?? 13;
    if (currentZoom < 15) {
      map.setZoom(16);
    }
  }, [map, coords]);

  return null;
}

function MapsApiWatcher({ onMapUnavailable }: { onMapUnavailable: () => void }) {
  const status = useApiLoadingStatus();

  useEffect(() => {
    if (status === APILoadingStatus.AUTH_FAILURE) {
      window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      onMapUnavailable();
    } else if (status === APILoadingStatus.FAILED) {
      onMapUnavailable();
    }
  }, [status, onMapUnavailable]);

  return null;
}

export function CustomerLocationPicker({
  locationUrl,
  locationLat,
  locationLng,
  quotaExceeded = false,
  compact = false,
  onChange,
}: CustomerLocationPickerProps) {
  const [locatingGps, setLocatingGps] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [mapUnavailable, setMapUnavailable] = useState(false);
  const [showMap, setShowMap] = useState(!compact);

  const hasValidCoords =
    typeof locationLat === 'number' &&
    Number.isFinite(locationLat) &&
    typeof locationLng === 'number' &&
    Number.isFinite(locationLng);

  const activeCoords = hasValidCoords
    ? { lat: locationLat, lng: locationLng }
    : null;

  const canRenderInteractiveMap =
    Boolean(MAPS_API_KEY) && !quotaExceeded && !mapUnavailable;

  function selectCoordinates(lat: number, lng: number) {
    const cleanLat = roundCoord(lat);
    const cleanLng = roundCoord(lng);
    setGpsError(null);
    onChange({
      locationUrl: buildGoogleMapsUrl(cleanLat, cleanLng),
      locationLat: cleanLat,
      locationLng: cleanLng,
    });
  }

  function handleUseCurrentGps() {
    if (!('geolocation' in navigator)) {
      setGpsError(
        'Tu navegador no permite obtener el GPS automáticamente. Pega el enlace de Google Maps.'
      );
      return;
    }

    setLocatingGps(true);
    setGpsError(null);

    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocatingGps(false);
        setShowMap(true);
        selectCoordinates(position.coords.latitude, position.coords.longitude);
      },
      (err) => {
        setLocatingGps(false);
        if (err.code === err.PERMISSION_DENIED) {
          setGpsError(
            'Permiso de ubicación denegado. Activa el GPS en tu celular o toca el mapa para marcar tu punto.'
          );
        } else if (err.code === err.TIMEOUT) {
          setGpsError(
            'Tiempo agotado al buscar señal GPS. Intenta de nuevo o marca tu punto en el mapa.'
          );
        } else {
          setGpsError(
            'No pudimos leer tu ubicación GPS ahora. Puedes marcarla en el mapa o pegar tu enlace.'
          );
        }
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 0,
      }
    );
  }

  function handleMapClick(ev: MapMouseEvent) {
    const latLng = ev.detail.latLng;
    if (!latLng) return;
    selectCoordinates(latLng.lat, latLng.lng);
  }

  function handleManualUrlChange(rawValue: string) {
    setGpsError(null);
    const parsed = extractCoordsFromMapsUrl(rawValue);
    if (parsed) {
      onChange({
        locationUrl: rawValue,
        locationLat: parsed.lat,
        locationLng: parsed.lng,
      });
    } else {
      onChange({
        locationUrl: rawValue,
        locationLat: undefined,
        locationLng: undefined,
      });
    }
  }

  function handleClearLocation() {
    setGpsError(null);
    onChange({
      locationUrl: '',
      locationLat: undefined,
      locationLng: undefined,
    });
  }

  return (
    <div className="border border-stone-200 rounded-xl p-3.5 bg-stone-50/70 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <MapPin className="w-4 h-4 text-emerald-800 shrink-0" />
          <span className="text-xs font-semibold text-stone-900">
            Ubicación en Google Maps del celular (opcional)
          </span>
        </div>

        {compact && canRenderInteractiveMap && (
          <button
            type="button"
            onClick={() => setShowMap((prev) => !prev)}
            className="text-xs font-medium text-emerald-900 hover:underline"
          >
            {showMap ? 'Ocultar mapa' : 'Elegir en mapa'}
          </button>
        )}
      </div>

      {/* Primary GPS Action & Clear */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleUseCurrentGps}
          disabled={locatingGps}
          className="w-full sm:w-auto sm:flex-1 min-w-0 min-h-[44px] inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-lg hover:bg-emerald-800 disabled:opacity-60 transition-colors"
        >
          <LocateFixed className={`w-4 h-4 ${locatingGps ? 'animate-pulse' : ''}`} />
          {locatingGps
            ? 'Obteniendo GPS del celular...'
            : 'Usar mi ubicación GPS actual'}
        </button>

        {locationUrl && (
          <a
            href={locationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-emerald-900 bg-white border border-emerald-200 rounded-lg hover:bg-emerald-50 transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            Abrir mapa
          </a>
        )}

        {(locationUrl || activeCoords) && (
          <button
            type="button"
            onClick={handleClearLocation}
            aria-label="Quitar ubicación"
            className="min-h-[42px] inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-stone-600 bg-white border border-stone-200 rounded-lg hover:bg-stone-100 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Interactive Google Map */}
      {canRenderInteractiveMap && showMap && (
        <div className="space-y-1.5">
          <div className="w-full h-52 sm:h-60 rounded-xl overflow-hidden border border-stone-200 bg-stone-100 relative">
            <APIProvider
              apiKey={MAPS_API_KEY}
              libraries={['marker']}
              language="es"
              region="PY"
            >
              <MapsApiWatcher onMapUnavailable={() => setMapUnavailable(true)} />
              <GoogleMap
                mapId="DEMO_MAP_ID"
                defaultCenter={activeCoords || DEFAULT_CENTER}
                defaultZoom={activeCoords ? 16 : 13}
                gestureHandling="greedy"
                streetViewControl={false}
                mapTypeControl={false}
                internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
                onClick={handleMapClick}
                className="w-full h-full"
              >
                <MapCameraSync coords={activeCoords} />
                {activeCoords && (
                  <AdvancedMarker
                    position={activeCoords}
                    draggable
                    title="Ubicación de entrega"
                    onDragEnd={(event) => {
                      const pos = event.latLng;
                      if (pos) {
                        selectCoordinates(pos.lat(), pos.lng());
                      }
                    }}
                  >
                    <Pin
                      background="#065f46"
                      borderColor="#064e3b"
                      glyphColor="#ffffff"
                    />
                  </AdvancedMarker>
                )}
              </GoogleMap>
            </APIProvider>
          </div>
          <p className="text-[11px] text-stone-500">
            Toca el mapa o arrastra el marcador verde para ajustar tu punto exacto de entrega.
          </p>
        </div>
      )}

      {/* Paste or View Google Maps Link */}
      <div>
        <input
          type="url"
          value={locationUrl}
          onChange={(e) => handleManualUrlChange(e.target.value)}
          placeholder="O pega aquí tu enlace de Google Maps (ej. https://maps.app.goo.gl/...)"
          className="w-full min-h-[42px] px-3 py-2 text-base sm:text-xs bg-white border border-stone-200 rounded-lg focus:outline-none focus:border-emerald-800"
        />
      </div>

      {activeCoords && (
        <p className="text-[11px] font-mono-num text-emerald-900 font-medium">
          Ubicación lista: {activeCoords.lat}, {activeCoords.lng}
        </p>
      )}

      {gpsError && (
        <p className="text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
          {gpsError}
        </p>
      )}
    </div>
  );
}
