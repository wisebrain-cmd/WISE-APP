(() => {
  "use strict";

  // HERO: A changing photographic horizon that opens a real place in WSE's map and directory.
  window.WSE_DESTINATIONS = Object.freeze([
    {
      id: "geonames-1857910", name: "Kyoto", country: "Japan", countryCode: "JP", region: "East Asia",
      category: "Culture & gardens", mood: "Find a slower rhythm", bestFor: ["culture", "weekend"],
      description: "Lantern-lit lanes, quiet gardens, and a deep sense of craft.", latitude: 35.0116, longitude: 135.7681,
      image: "photo-1493976040374-85c8e12f0c0e", alt: "A traditional street in Kyoto framed by autumn leaves"
    },
    {
      id: "geonames-2267057", name: "Lisbon", country: "Portugal", countryCode: "PT", region: "Southern Europe",
      category: "Coastal city", mood: "Follow the ocean air", bestFor: ["coast", "weekend"],
      description: "Ride the hills, follow the tiled streets, and let the Atlantic set the pace.", latitude: 38.7223, longitude: -9.1393,
      image: "photo-1555881400-74d7acaacd8b", alt: "Lisbon rooftops in warm evening light"
    },
    {
      id: "geonames-3369157", name: "Cape Town", country: "South Africa", countryCode: "ZA", region: "Southern Africa",
      category: "Mountain & ocean", mood: "Take the scenic route", bestFor: ["nature", "coast", "weekend"],
      description: "Pair ocean air with mountain views and a day in the city's colorful neighborhoods.", latitude: -33.9249, longitude: 18.4241,
      image: "photo-1580060839134-75a5edca2e99", alt: "Cape Town and Table Mountain beside the sea"
    },
    {
      id: "geonames-3128760", name: "Barcelona", country: "Spain", countryCode: "ES", region: "Southern Europe",
      category: "Art & architecture", mood: "Let the day unfold", bestFor: ["culture", "weekend"],
      description: "Take the long way through bold architecture, neighborhood markets, and seaside walks.", latitude: 41.3874, longitude: 2.1686,
      image: "photo-1539037116277-4db20889f2d4", alt: "Barcelona architecture in golden sunlight"
    },
    {
      id: "geonames-3176959", name: "Florence", country: "Italy", countryCode: "IT", region: "Southern Europe",
      category: "History & art", mood: "Make time for the details", bestFor: ["culture", "weekend"],
      description: "Leave room for riverside strolls, Renaissance treasures, and a long lunch.", latitude: 43.7696, longitude: 11.2558,
      image: "photo-1516483638261-f4dbaf036963", alt: "Historic Florence rooftops and architecture"
    },
    {
      id: "geonames-6173331", name: "Vancouver", country: "Canada", countryCode: "CA", region: "North America",
      category: "City & nature", mood: "Keep the outdoors close", bestFor: ["nature", "weekend"],
      description: "Trade a lively waterfront for forest trails without leaving the city.", latitude: 49.2827, longitude: -123.1207,
      image: "photo-1517935706615-2717063c2225", alt: "Vancouver skyline backed by mountains"
    },
    {
      id: "geonames-2306104", name: "Accra", country: "Ghana", countryCode: "GH", region: "West Africa",
      category: "Coast & culture", mood: "Meet the city's energy", bestFor: ["culture", "coast"],
      description: "Explore a coastal capital shaped by music, food, and everyday creativity.", latitude: 5.6037, longitude: -0.1870,
      image: "photo-1576485290814-1c72aa4bbb8e", alt: "A lively coastal city street in Accra"
    }
  ].map(destination => Object.freeze(destination)));
})();
