# VoltPulse Actual Electricity Bill Frontend Update

This update adds actual electricity bill upload and actual-vs-saved-appliance-usage comparison to the existing Billing Prediction page.

## Install
1. Back up the current `index.html`, `script.js`, and `style.css`.
2. Copy the three files in this folder into:
   `frontend/voltpulse_complete/`
3. Keep your existing `assets/` folder unchanged.
4. Keep the FastAPI backend running at `http://127.0.0.1:8000`.
5. Open or refresh VoltPulse, log in, select a registered house, and open **Billing Prediction**.

## Upload fields
- Billing period start and end
- Actual consumption in kWh (manually copied from the electricity bill)
- Bill amount (optional)
- Bill file (PDF, PNG or JPG, up to 10 MB)

The PDF/image is stored as an attachment. This frontend does not perform OCR or automatically extract kWh from the file. Uploads use the authenticated `POST /actual-bills/{houseid}` endpoint; history uses `GET /actual-bills/{houseid}`.

Only the three frontend source files are included. Do not replace your backend or existing assets folder with this update.
