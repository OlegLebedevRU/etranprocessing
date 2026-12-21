# Schema 038. Concurrent camera and display

ProcessingBackend migration 038 keeps existing sessions exclusive. A negotiated
video session holds either the camera or the desktop slot. Each active row has
its own provider session, lease and metering cursor. Console and exclusive rows
occupy both slots. A second channel requires the same operator and browser
session, enforced by app1. Apply 038 before starting the updated portal.
