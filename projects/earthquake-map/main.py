import html
from js import document, console


# The page listens for exactly one of map:loaded / map:error per run. map:loaded
# means the iframe is inserted; the page then waits for Leaflet to start inside it.
def signal(name):
    event = document.createEvent('Event')
    event.initEvent(name, True, True)
    document.dispatchEvent(event)


try:
    # Imported here so a failed package load also reports map:error
    import folium
    import pandas as pd
    from pyodide.http import open_url

    # Pinned to a commit: the legend in earthquakes_pr.html states this file's
    # quake count and dates, so update both together
    url = "https://raw.githubusercontent.com/netteNz/earthquakes-pr/511749f5bddb51c0033b44c07c3c7a61d606c62c/query45.csv"

    # Centred on the south coast cluster rather than the island, so 35 of the 37
    # quakes are in view at this zoom, phones included
    pr = folium.Map(location=[18.0, -66.8],
                    zoom_start=10,
                    tiles=None,
                    prefer_canvas=True,
                    control_scale=True,
                    width='100%',
                    height='100%'
                  )
    
    # CARTO basemaps now require an API key; Esri World Dark Gray is a keyless
    # stopgap until tiles are self-hosted.
    folium.TileLayer(
        tiles="https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
        attr="Tiles &copy; Esri &mdash; Sources: Esri, HERE, Garmin, &copy; OpenStreetMap contributors, and the GIS user community",
        name="Esri Dark Gray",
        max_native_zoom=16,
        max_zoom=16,
    ).add_to(pr)

    pr.get_name()  # Force initialization
    # The map renders in an srcdoc iframe, so the page's CSS variables and fonts
    # don't reach it. Hexes are literals mirroring main.css tokens: panel-raised
    # #1c2128, rule #30363d, ink #e6edf3, ink-muted #8b949e, accent #cba6f7.
    # !important is needed because Leaflet/Bootstrap CSS loads after this block.
    pr.get_root().header.add_child(folium.Element("""
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Recursive:wght,CASL,MONO@300..800,0..1,0..1&display=swap">
        <style>
            /* Stays dark before the map draws, or if Leaflet fails to load */
            html, body { background: #0d1117 !important; }

            .leaflet-container {
                background: #0d1117 !important;
                font-family: 'Recursive', system-ui, -apple-system, 'Segoe UI', sans-serif !important;
                font-variation-settings: "MONO" 0, "CASL" 0;
            }

            .leaflet-popup-content-wrapper {
                background: #1c2128 !important;
                color: #e6edf3 !important;
                border: 1px solid #30363d !important;
                border-radius: 10px !important;
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35) !important;
            }

            .leaflet-popup-tip {
                background: #1c2128 !important;
                border: 1px solid #30363d !important;
                box-shadow: none !important;
            }

            .leaflet-popup-content {
                margin: 0 !important;
                padding: 0 !important;
            }

            .eq-popup {
                min-width: 200px;
                padding: 12px 14px;
                font-size: 14px;
                line-height: 1.5;
            }

            /* Right padding keeps the heading clear of the close button */
            .eq-popup h3 {
                margin: 0 0 8px;
                padding: 0 20px 6px 0;
                border-bottom: 1px solid #30363d;
                font-size: 16px;
                font-weight: 600;
                font-variation-settings: "MONO" 0, "CASL" 0.5;
            }

            .eq-row { margin-top: 4px; }
            .eq-label { color: #8b949e; }
            .eq-value { font-variant-numeric: tabular-nums; }
            .eq-mag { font-weight: 600; }
            .eq-mag-dot {
                display: inline-block;
                width: 10px;
                height: 10px;
                margin: 0 6px 0 2px;
                border-radius: 50%;
            }

            .leaflet-container a.leaflet-popup-close-button { color: #8b949e !important; }
            .leaflet-container a.leaflet-popup-close-button:hover { color: #e6edf3 !important; }

            .leaflet-bar {
                border: 1px solid #30363d !important;
                border-radius: 6px !important;
                box-shadow: none !important;
            }

            .leaflet-bar a {
                background-color: #1c2128 !important;
                border-bottom-color: #30363d !important;
                color: #e6edf3 !important;
            }

            .leaflet-bar a.leaflet-disabled { color: #8b949e !important; }

            .leaflet-control-scale-line {
                background: rgba(28, 33, 40, 0.85) !important;
                border-color: #8b949e !important;
                color: #e6edf3 !important;
                text-shadow: none !important;
            }

            .leaflet-control-attribution {
                background: rgba(28, 33, 40, 0.85) !important;
                color: #8b949e !important;
            }

            /* The attribution wraps on narrow screens; lift the scale clear of it */
            @media (max-width: 900px) {
                .leaflet-bottom.leaflet-left { bottom: 40px; }
            }

            .leaflet-control-attribution a { color: #e6edf3 !important; }

            .leaflet-container a:focus-visible { outline: 2px solid #cba6f7 !important; }
        </style>
    """))
    
    data = open_url(url)
    
    df = pd.read_csv(data,
                    usecols=['latitude', 'longitude', 'place', 'mag', 'time'],
                    )
    
    # Blue, yellow, red: distinct with red-green colour blindness and on both the
    # gray land and darker sea tiles. Hexes mirror the legend dots in earthquakes_pr.html.
    def get_circle_color(magnitude):
        if pd.isna(magnitude) or magnitude < 5.0:
            return '#4aa3ff'
        elif magnitude < 6.0:
            return '#ffc83d'
        else:
            return '#ff4d5e'
    
    # Largest first, so smaller circles are drawn on top and stay clickable
    for index, row in df.sort_values('mag', ascending=False).iterrows():
        # 6px at M4.5 to 20px at M6.4 (the data's range), so the dense south coast
        # cluster stays readable. A missing magnitude would give radius NaN, which
        # Leaflet can't draw, so it gets the minimum.
        radius = 6 if pd.isna(row['mag']) else max(6, 6 + 14 * (row['mag'] - 4.5) / 1.9)
        color = get_circle_color(row['mag'])  # Set color based on magnitude
        
        # Times in the CSV are UTC. Only the magnitude colour varies per quake.
        time_utc = pd.to_datetime(row['time'], utc=True).strftime('%Y-%m-%d %H:%M:%S UTC')
        popup_html = f"""
<div class="eq-popup">
    <h3>Earthquake details</h3>
    <div class="eq-row"><span class="eq-label">Location:</span> <span class="eq-value">{html.escape(str(row['place']))}</span></div>
    <div class="eq-row"><span class="eq-label">Magnitude:</span> <span class="eq-mag-dot" style="background: {color};"></span><span class="eq-value eq-mag">{row['mag']}</span></div>
    <div class="eq-row"><span class="eq-label">Coordinates:</span> <span class="eq-value">{row['latitude']:.4f}, {row['longitude']:.4f}</span></div>
    <div class="eq-row"><span class="eq-label">Time:</span> <span class="eq-value">{time_utc}</span></div>
</div>
        """
        
        # Add the CircleMarker to the map with enhanced popup
        folium.CircleMarker(location=(row['latitude'], row['longitude']),
                            radius=radius,
                            stroke=False,
                            fill=True,
                            fill_color=color,
                            fill_opacity=0.75,  # overlaps show through
                            # Pan far enough down that the page's top-right legend
                            # doesn't cover the popup on phones
                            popup=folium.Popup(popup_html, max_width=300,
                                               autoPanPaddingTopLeft=[10, 195]),
                            ).add_to(pr)
    
    map_html = pr._repr_html_()
    # Edit only the wrapper markup before srcdoc, never the escaped map document
    # inside it. Each replacement is a no-op if folium/branca output changes.
    wrapper, srcdoc_attr, srcdoc = map_html.partition(' srcdoc="')
    # Remove Folium's default aspect-ratio padding to allow full-viewport height on mobile
    wrapper = wrapper.replace('style="width:100%;"', 'style="width:100%; height:100%;"')
    wrapper = wrapper.replace('height:0;padding-bottom:60%;', 'height:100%;')
    # Jupyter-only hint that would sit behind the map
    wrapper = wrapper.replace('<span style="color:#565656">Make this Notebook Trusted to load map: File -> Trust Notebook</span>', '')
    if srcdoc_attr:
        srcdoc_attr = ' title="Map of earthquakes near Puerto Rico"' + srcdoc_attr
    map_html = wrapper + srcdoc_attr + srcdoc
    
    element = document.getElementById("folium")
    if not element:
        raise RuntimeError("Element with ID 'folium' not found")
    element.innerHTML = map_html
except Exception as e:
    console.error(f"Error: {str(e)}")
    signal('map:error')
else:
    console.log("Map loaded successfully")
    signal('map:loaded')
