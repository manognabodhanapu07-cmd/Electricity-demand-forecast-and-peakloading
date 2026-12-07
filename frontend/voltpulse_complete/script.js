
    // Core Relational/JSON State Architecture: houses, appliances, consumption_logs
    const STORAGE_KEY = 'voltpulse_state_v1';
    const API_BASE_URL = 'https://vidyut-sanket-api.onrender.com';
    let backendApplianceCatalogue = [];
    let latestBackendForecast = null;
    let backendForecastSaveInProgress = false;
    let billEstimateRequestId = 0;
    let monthlyUsageRequestId = 0;
    let latestMonthlyUsage = null;
    const BACKEND_TOKEN_KEY = 'peakwise_access_token';
    let backendAccessToken = localStorage.getItem(BACKEND_TOKEN_KEY) || '';

    async function backendRequest(path, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (backendAccessToken) headers.Authorization = `Bearer ${backendAccessToken}`;
      const response = await fetch(`${API_BASE_URL}${path}`, { ...options, headers });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || data.message || `Request failed (${response.status})`);
      return data;
    }
    let appState = {
      activeHouseId: 'guest',
      houses: [],
      appliances: [],
      consumption_logs: [],
      challengeDays: [],
      wheelTargetPct: 0,
      account: null,
      totalCompletedDays: 0,
      lastQuizDate: null,
      rewardedMilestones: []
    };

    // Appliance catalogue supplied for this project. Wattage is internal and never shown as an editable field.
    let applianceCatalogue = [];
    async function populateApplianceCatalogue(){
      const select=document.getElementById('presetSelect');
      select.innerHTML='<option value="">Loading supported appliances…</option>';
      try {
        const response=await fetch(`${API_BASE_URL}/appliances`);
        if(!response.ok) throw new Error(`Appliance catalogue request failed (${response.status})`);
        backendApplianceCatalogue=await response.json();
        applianceCatalogue=backendApplianceCatalogue.map(item=>[item.appliance_name,item.average_power_watts,'Night']);
        select.innerHTML='<option value="">Select an appliance</option>'+applianceCatalogue.map(([name,watts,schedule])=>`<option value="${name}|${watts}|${schedule}">${name}</option>`).join('');
        if(applianceCatalogue.length) select.selectedIndex=1;
        applyAppliancePreset();
        const hint=document.getElementById('appliancePowerHint');
        if(hint) hint.textContent=`${backendApplianceCatalogue.length} appliances loaded from Vidyut Sanket database.`;
      } catch(error) {
        console.error('Appliance catalogue error:',error);
        select.innerHTML='<option value="">Could not load appliances — check backend</option>';
        showToast('Could not load appliances. Make sure the FastAPI backend is running.');
      }
    }


    let guestAppliances = [];

    let timeChart = null;
    let shareChart = null;
    let currentTimeframe = 'hourly';
    let currentRotation = 0;
    let pendingUserId = null;

    // Load persisted state from localStorage if registered houses exist
    function initApp() {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        try {
          const parsed = JSON.parse(saved);
          if (parsed && Array.isArray(parsed.houses) && parsed.houses.length > 0) {
            appState = parsed;
          }
        } catch (e) { console.error(e); }
      }
      populateApplianceCatalogue();
      renderHouseSelector();
      updateLoginButtonState();
      updateGreeting();
      buildTreeLeaves();
      renderChallengeGrid();
      drawSpinWheel();
      recalculateAll();
    }

    function updateGreeting() { const now=new Date(); const d=document.getElementById('todayDate'); if(d)d.textContent=now.toLocaleDateString(({en:'en-IN',te:'te-IN',hi:'hi-IN'}[localStorage.getItem('volt_language')||'en']),{weekday:'long',day:'numeric',month:'long',year:'numeric'}); if(typeof updateGreetingLanguage==='function')updateGreetingLanguage(localStorage.getItem('volt_language')||'en'); else {const h=now.getHours();const el=document.getElementById('dynamicGreeting');if(el)el.textContent=h<12?'Good Morning':h<17?'Good Afternoon':'Good Evening';} }

    function persistState() {
      if (appState.houses.length > 0) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
      }
    }

    function showToast(msg) {
      const el = document.getElementById('toastBanner');
      document.getElementById('toastMessage').textContent = msg;
      el.classList.remove('hidden');
      setTimeout(() => el.classList.add('hidden'), 3400);
    }

    function getActiveAppliances() {
      if (appState.activeHouseId === 'guest') return guestAppliances;
      return appState.appliances.filter(a => a.house_id === appState.activeHouseId);
    }

    function applyAppliancePreset() {
      const val = document.getElementById('presetSelect').value;
      if (!val) return;
      const [name, watts, schedule] = val.split('|');
      document.getElementById('applianceWatts').value = watts;
      document.getElementById('applianceSchedule').value = schedule;
      const hint=document.getElementById('appliancePowerHint');
      if(hint) hint.textContent = `${name} selected — standard power rating is applied automatically.`;
    }

    async function handleAddAppliance(e) {
      e.preventDefault();
      const preset=document.getElementById('presetSelect').value;
      if(!preset){showToast('Please select an appliance from the backend catalogue.');return;}
      const [name,watts,schedule]=preset.split('|');
      const quantity=Number(document.getElementById('applianceQty').value);
      const daily_usage_hours=Number(document.getElementById('applianceHours').value);
      if(!Number.isInteger(quantity)||quantity<1||quantity>100||!Number.isFinite(daily_usage_hours)||daily_usage_hours<=0||daily_usage_hours>24){showToast('Enter quantity 1–100 and usage hours greater than 0 up to 24.');return;}
      const entry={id:'app_'+Date.now(),house_id:appState.activeHouseId,appliance_name:name,power_rating_watts:Number(watts),quantity,daily_usage_hours,schedule};
      if(appState.activeHouseId==='guest') guestAppliances.push(entry);
      else {appState.appliances.push(entry);persistState();}
      showToast(`Added ${name}. Sending your appliance list to Vidyut Sanket…`);
      recalculateAll();
      await runBackendForecast();
      showPage('forecasting');
    }

    function getBackendAppliancePayload(){
      return getActiveAppliances().map(item=>({appliance_name:item.appliance_name,number_of_appliances:Number(item.quantity),usage_hours:Number(item.daily_usage_hours)}));
    }

    async function runBackendForecast({saveToAccount = false} = {}){
      const appliances=getBackendAppliancePayload();
      const status=document.getElementById('backendForecastStatus');
      const result=document.getElementById('backendForecastResult');
      if(!appliances.length){if(status)status.textContent='Add at least one appliance before requesting a forecast.';if(result)result.classList.add('hidden');return null;}
      if(saveToAccount && backendForecastSaveInProgress){
        if(status)status.textContent='Your forecast is already being saved. Please wait…';
        return null;
      }
      if(saveToAccount) backendForecastSaveInProgress=true;
      const horizon=Number(document.getElementById('forecastHorizon')?.value||12);
      if(status)status.textContent=`Requesting ${horizon}-hour forecast from Vidyut Sanket…`;
      try{
        const data=await backendRequest('/forecast',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({horizon_hours:horizon,appliances,season_multiplier:Number(document.getElementById('seasonSelector')?.value||1)})});
        latestBackendForecast=data;
        const costData=await backendRequest('/cost',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({forecast_token:data.forecast_token})});
        document.getElementById('backendPredictedKwh').textContent=`${Number(data.predicted_kwh_for_target_hour).toFixed(4)} kWh`;
        document.getElementById('backendPredictedKw').textContent=`${Number(data.predicted_power_kw).toFixed(4)} kW`;
        document.getElementById('backendPredictedCost').textContent=`₹${Number(costData.estimated_bill).toFixed(2)}`;
        document.getElementById('backendForecastTime').textContent=`Target time: ${new Date(data.prediction_time).toLocaleString('en-IN')} · ${data.appliance_details.length} appliance type(s) · Token valid for ${data.save_expires_in_minutes} minutes.`;
        result.classList.remove('hidden');
        status.textContent=`${data.message} Your ${horizon}-hour model result is ready.`;

        // Only an explicit Run Forecast action saves a new record for a signed-in user.
        // Automatic refreshes after appliance changes calculate results without creating history rows.
        if(saveToAccount && backendAccessToken && appState.activeHouseId && appState.activeHouseId !== 'guest'){
          try{
            await backendRequest('/save-forecast',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({forecast_token:data.forecast_token,houseid:appState.activeHouseId})});
            status.textContent += ' Saved to your Vidyut Sanket account.';
            await refreshMonthlyUsage();
            loadForecastHistory();
          }catch(saveError){
            console.error('Forecast save error:',saveError);
            status.textContent += ` Forecast generated, but database save failed: ${saveError.message}`;
          }
        }
        if(typeof showToast==='function')showToast('Real Vidyut Sanket forecast received successfully.');
        return data;
      }catch(error){
        console.error('Vidyut Sanket forecast error:',error);
        if(status)status.textContent=`Forecast unavailable: ${error.message}`;
        if(result)result.classList.add('hidden');
        showToast(`Forecast error: ${error.message}`);
        return null;
      } finally {
        if(saveToAccount) backendForecastSaveInProgress=false;
      }
    }


    function escapeHistoryText(value) {
      return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    }

    async function loadForecastHistory() {
      const status=document.getElementById('forecastHistoryStatus');
      const body=document.getElementById('forecastHistoryBody');
      if(!status || !body) return;
      if(!backendAccessToken || !appState.activeHouseId || appState.activeHouseId==='guest') {
        status.textContent='Log in and select a registered house to view saved forecast history.';
        body.innerHTML='<tr><td colspan="6" class="py-4 text-slate-400">No saved forecast history available in guest mode.</td></tr>';
        return;
      }
      status.textContent=`Loading saved predictions for ${appState.activeHouseId}…`;
      body.innerHTML='<tr><td colspan="6" class="py-4 text-slate-400">Loading history from Vidyut Sanket…</td></tr>';
      try {
        const rows=await backendRequest(`/predictions/${encodeURIComponent(appState.activeHouseId)}`);
        if(!Array.isArray(rows)) throw new Error('The predictions endpoint returned an unexpected response.');
        if(!rows.length) {
          status.textContent=`No saved predictions found for house ${appState.activeHouseId}.`;
          body.innerHTML='<tr><td colspan="6" class="py-4 text-slate-400">No predictions have been saved for this house yet.</td></tr>';
          return;
        }
        rows.sort((a,b)=>new Date(b.prediction_date||0)-new Date(a.prediction_date||0));
        body.innerHTML=rows.map(row=>{
          const bill=row.predicted_bill==null?'—':`${escapeHistoryText(row.currency||'INR')} ${Number(row.predicted_bill).toFixed(2)}`;
          const tariff=row.tariff_per_kwh==null?'—':`${escapeHistoryText(row.currency||'INR')} ${Number(row.tariff_per_kwh).toFixed(2)} / kWh`;
          const date=row.prediction_date?new Date(row.prediction_date).toLocaleString('en-IN'):'—';
          return `<tr><td class="py-3 pr-3 font-semibold">${escapeHistoryText(row.prediction_id)}</td><td class="px-3 py-3">${escapeHistoryText(row.horizon_hours)} hour(s)</td><td class="px-3 py-3 font-bold text-emerald-300">${Number(row.predicted_kwh).toFixed(4)} kWh</td><td class="px-3 py-3">${bill}</td><td class="px-3 py-3">${tariff}</td><td class="py-3 pl-3 text-slate-300">${escapeHistoryText(date)}</td></tr>`;
        }).join('');
        status.textContent=`${rows.length} saved prediction(s) loaded from the Vidyut Sanket database for house ${appState.activeHouseId}.`;
      } catch(error) {
        console.error('Forecast history error:',error);
        status.textContent=`Could not load forecast history: ${error.message}`;
        body.innerHTML='<tr><td colspan="6" class="py-4 text-rose-300">Unable to retrieve history. Check your login session and backend connection, then refresh.</td></tr>';
      }
    }

    function deleteAppliance(id) {
      if (appState.activeHouseId === 'guest') {
        guestAppliances = guestAppliances.filter(a => a.id !== id);
      } else {
        appState.appliances = appState.appliances.filter(a => a.id !== id);
        persistState();
      }
      recalculateAll();
      if(getActiveAppliances().length) runBackendForecast();
      else {latestBackendForecast=null;const status=document.getElementById('backendForecastStatus');const result=document.getElementById('backendForecastResult');if(status)status.textContent='Add at least one appliance before requesting a forecast.';if(result)result.classList.add('hidden');}
    }

    function loadDemoHousePreset() {
      const demoItems=[
        {appliance_name:'Water Heater',power_rating_watts:2000,quantity:1,daily_usage_hours:1,schedule:'Morning'},
        {appliance_name:'Television',power_rating_watts:120,quantity:1,daily_usage_hours:4,schedule:'Evening'},
        {appliance_name:'Washing Machine',power_rating_watts:500,quantity:1,daily_usage_hours:1,schedule:'Morning'}
      ];
      const available=new Set(backendApplianceCatalogue.map(a=>a.appliance_name));
      demoItems.filter(d=>available.has(d.appliance_name)).forEach((d,idx)=>{
        const item={id:'demo_'+Date.now()+idx,house_id:appState.activeHouseId,...d};
        if(appState.activeHouseId==='guest')guestAppliances.push(item);else appState.appliances.push(item);
      });
      persistState();showToast('Sample appliances added.');recalculateAll();runBackendForecast();
    }


    // Load the authenticated house's month-to-date usage and projection.
    // This endpoint is read-only; daily rows are created only by explicit forecast saves.
    async function refreshMonthlyUsage() {
      const requestId = ++monthlyUsageRequestId;
      const houseId = appState.activeHouseId;
      if (!backendAccessToken || !houseId || houseId === 'guest') {
        latestMonthlyUsage = null;
        return null;
      }
      try {
        const data = await backendRequest(`/monthly-usage/${encodeURIComponent(houseId)}`);
        if (requestId !== monthlyUsageRequestId || houseId !== appState.activeHouseId) return null;
        latestMonthlyUsage = data;
        const units = Number(data.projected_monthly_kwh || 0);
        const charge = Number(data.projected_energy_charge || 0);
        const unitsText = `${units.toFixed(2)} kWh`;
        const chargeText = `₹${charge.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
        const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
        setText('heroUnits', unitsText);
        // Keep the main dashboard, KPI card and billing desk on the same
        // registered-house monthly projection (energy charge only).
        setText('heroBill', chargeText);
        setText('kpiMonthlyKwh', unitsText);
        setText('kpiForecastNote', `${Number(data.month_to_date_kwh || 0).toFixed(2)} kWh logged across ${Number(data.logged_days || 0)} day(s) · projected for ${data.month}`);
        setText('kpiMonthlyBill', chargeText);
        setText('billingCurrentAmount', chargeText);
        setText('billingCurrentUnits', unitsText);
        setText('snapMonthlyKwh', unitsText);
        setText('snapMonthlyBill', chargeText);

        const breakdown = document.getElementById('billBreakdownContent');
        if (breakdown) {
          const dailyRows = Array.isArray(data.daily_usage) && data.daily_usage.length
            ? data.daily_usage.map(row => `<tr><td class="py-1 pr-3">${escapeHistoryText(row.date)}</td><td class="py-1 text-right">${Number(row.kwh).toFixed(4)} kWh</td></tr>`).join('')
            : '<tr><td colspan="2" class="py-2 text-slate-500">No saved daily usage yet for this month.</td></tr>';
          const applianceRows = Array.isArray(data.appliance_usage) && data.appliance_usage.length
            ? data.appliance_usage.map(row => `<tr><td class="py-1 pr-3">${escapeHistoryText(row.appliance_name)}</td><td class="py-1 text-right">${Number(row.month_to_date_kwh).toFixed(4)} kWh</td></tr>`).join('')
            : '<tr><td colspan="2" class="py-2 text-slate-500">No appliance usage recorded yet.</td></tr>';
          breakdown.innerHTML = `
            <div class="grid sm:grid-cols-2 gap-4">
              <div class="rounded-xl border border-slate-200 bg-slate-50 p-3">
                <h4 class="mb-2 font-bold text-slate-900">Month-to-date usage</h4>
                <p class="text-xs text-slate-600">${Number(data.month_to_date_kwh || 0).toFixed(4)} kWh recorded over ${Number(data.logged_days || 0)} logged day(s).</p>
                <p class="mt-2 text-xs text-slate-600">Average logged-day usage: <strong>${Number(data.average_logged_day_kwh || 0).toFixed(4)} kWh/day</strong></p>
                <p class="mt-2 text-xs text-slate-600">Projected monthly units: <strong>${units.toFixed(2)} kWh</strong></p>
              </div>
              <div class="rounded-xl border border-slate-200 bg-slate-50 p-3">
                <h4 class="mb-2 font-bold text-slate-900">Projected energy charge</h4>
                <p class="text-xl font-extrabold text-emerald-700">${chargeText}</p>
                <p class="mt-2 text-xs text-slate-600">Energy charge only. Fixed/customer charges, duty and FSA/FCA are not included.</p>
              </div>
              <div class="rounded-xl border border-slate-200 bg-white p-3">
                <h4 class="mb-2 font-bold text-slate-900">Daily usage</h4>
                <table class="w-full text-xs">${dailyRows}</table>
              </div>
              <div class="rounded-xl border border-slate-200 bg-white p-3">
                <h4 class="mb-2 font-bold text-slate-900">Appliance usage</h4>
                <table class="w-full text-xs">${applianceRows}</table>
              </div>
            </div>
            <p class="mt-3 text-xs text-slate-500">${escapeHistoryText(data.note || 'Projection based on saved daily usage records; it is not meter data.')}</p>`;
        }
        return data;
      } catch (error) {
        if (requestId !== monthlyUsageRequestId) return null;
        console.error('Monthly usage request failed:', error);
        latestMonthlyUsage = null;
        const note = document.getElementById('kpiForecastNote');
        if (note) note.textContent = `Monthly usage unavailable: ${error.message}`;
        return null;
      }
    }

    // Actual electricity bill upload and comparison.
    let actualBillRequestId = 0;

    async function loadActualBillHistory() {
      const status = document.getElementById('actualBillHistoryStatus');
      const list = document.getElementById('actualBillHistoryList');
      const houseLabel = document.getElementById('actualBillHouseLabel');
      if (!status || !list) return;

      const houseId = appState.activeHouseId;
      if (houseLabel) houseLabel.textContent = `Active house: ${houseId && houseId !== 'guest' ? houseId : 'Guest mode'}`;

      if (!backendAccessToken || !houseId || houseId === 'guest') {
        status.textContent = 'Log in and select a registered house to upload or view actual electricity bills.';
        list.innerHTML = '<div class="rounded-xl border border-amber-800 bg-amber-950/40 p-4 text-sm text-amber-200">Actual bill records are available for authenticated houses. Use the Login button at the top, then select a house.</div>';
        return;
      }

      const requestId = ++actualBillRequestId;
      status.textContent = `Loading bill records for ${houseId}…`;
      list.innerHTML = '<div class="rounded-xl border border-slate-700 p-4 text-sm text-slate-400">Loading actual bill records…</div>';

      try {
        const data = await backendRequest(`/actual-bills/${encodeURIComponent(houseId)}`);
        if (requestId !== actualBillRequestId || houseId !== appState.activeHouseId) return;
        const bills = Array.isArray(data.bills) ? data.bills : [];

        if (!bills.length) {
          status.textContent = `No actual electricity bills have been uploaded for ${houseId} yet.`;
          list.innerHTML = '<div class="lg:col-span-2 rounded-xl border border-dashed border-slate-600 p-5 text-sm text-slate-400">No bill records yet. Upload your first electricity bill above to compare actual units with saved appliance usage.</div>';
          return;
        }

        status.textContent = `${bills.length} bill record(s) found for ${houseId}.`;
        list.innerHTML = bills.map(bill => {
          const actual = Number(bill.actual_kwh || 0);
          const estimateAvailable = bill.saved_usage_estimate_kwh !== null && bill.saved_usage_estimate_kwh !== undefined;
          const estimate = estimateAvailable ? Number(bill.saved_usage_estimate_kwh) : null;
          const differenceAvailable = bill.difference_kwh !== null && bill.difference_kwh !== undefined;
          const difference = differenceAvailable ? Number(bill.difference_kwh) : null;
          const diffColor = difference === null ? 'text-slate-300' : difference > 0 ? 'text-amber-300' : difference < 0 ? 'text-sky-300' : 'text-emerald-300';
          const diffMeaning = difference === null
            ? 'No saved appliance estimate is available for this billing period.'
            : difference > 0
              ? 'Actual bill consumption is higher than the saved appliance estimate.'
              : difference < 0
                ? 'Saved appliance estimate is higher than actual bill consumption.'
                : 'Actual consumption and saved appliance estimate match.';
          const amount = bill.bill_amount === null || bill.bill_amount === undefined
            ? 'Not provided'
            : `₹${Number(bill.bill_amount).toLocaleString('en-IN', {maximumFractionDigits: 2})}`;
          return `
            <article class="rounded-xl border border-slate-700 bg-slate-900/80 p-4">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p class="text-xs font-bold uppercase tracking-wide text-emerald-300">${escapeHistoryText(bill.period_start)} to ${escapeHistoryText(bill.period_end)}</p>
                  <p class="mt-1 text-sm font-extrabold text-white">${escapeHistoryText(bill.filename || 'Electricity bill')}</p>
                </div>
                <span class="rounded-full border border-slate-600 px-2.5 py-1 text-[11px] font-bold text-slate-300">Bill #${Number(bill.bill_id)}</span>
              </div>
              <div class="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3">
                <div class="rounded-lg bg-slate-800 p-3"><p class="text-[11px] text-slate-400">Actual bill units</p><p class="mt-1 text-lg font-extrabold text-white">${actual.toFixed(3)} kWh</p></div>
                <div class="rounded-lg bg-slate-800 p-3"><p class="text-[11px] text-slate-400">Saved usage estimate</p><p class="mt-1 text-lg font-extrabold text-white">${estimate === null ? '—' : `${estimate.toFixed(3)} kWh`}</p></div>
                <div class="col-span-2 sm:col-span-1 rounded-lg bg-slate-800 p-3"><p class="text-[11px] text-slate-400">Bill amount</p><p class="mt-1 text-lg font-extrabold text-emerald-300">${amount}</p></div>
              </div>
              <div class="mt-3 rounded-lg border border-slate-700 bg-slate-950/60 p-3">
                <p class="text-[11px] text-slate-400">Difference (actual − estimate)</p>
                <p class="mt-1 text-xl font-extrabold ${diffColor}">${difference === null ? 'Not available' : `${difference > 0 ? '+' : ''}${difference.toFixed(3)} kWh`}</p>
                <p class="mt-1 text-xs text-slate-400">${diffMeaning}</p>
              </div>
            </article>`;
        }).join('');
      } catch (error) {
        if (requestId !== actualBillRequestId) return;
        status.textContent = `Could not load actual bill records: ${error.message}`;
        list.innerHTML = '<div class="lg:col-span-2 rounded-xl border border-rose-800 bg-rose-950/40 p-4 text-sm text-rose-200">Bill records could not be loaded. Check your login and backend connection, then refresh.</div>';
      }
    }

    async function handleActualBillUpload(event) {
      event.preventDefault();
      const houseId = appState.activeHouseId;
      const status = document.getElementById('actualBillUploadStatus');
      const form = document.getElementById('actualBillUploadForm');
      const button = document.getElementById('actualBillUploadButton');

      if (!backendAccessToken || !houseId || houseId === 'guest') {
        status.textContent = 'Please log in and select a registered house before uploading a bill.';
        showToast('Login and select a registered house first.');
        return;
      }

      const start = document.getElementById('actualBillPeriodStart').value;
      const end = document.getElementById('actualBillPeriodEnd').value;
      const actualKwh = Number(document.getElementById('actualBillKwh').value);
      const amountText = document.getElementById('actualBillAmount').value.trim();
      const file = document.getElementById('actualBillFile').files[0];

      if (!start || !end || end < start) {
        status.textContent = 'Enter a valid billing period. The end date must be on or after the start date.';
        return;
      }
      if (!Number.isFinite(actualKwh) || actualKwh <= 0) {
        status.textContent = 'Enter the actual kWh printed on your electricity bill.';
        return;
      }
      if (!file) {
        status.textContent = 'Choose your electricity bill PDF, PNG or JPG file.';
        return;
      }
      if (file.size > 10 * 1024 * 1024) {
        status.textContent = 'The selected file is larger than 10 MB. Choose a smaller PDF or image.';
        return;
      }
      const allowed = /\.(pdf|png|jpe?g)$/i.test(file.name);
      if (!allowed) {
        status.textContent = 'Only PDF, PNG and JPG files are supported.';
        return;
      }

      const formData = new FormData();
      formData.append('period_start', start);
      formData.append('period_end', end);
      formData.append('actual_kwh', String(actualKwh));
      if (amountText !== '') formData.append('bill_amount', amountText);
      formData.append('bill_file', file);

      button.disabled = true;
      button.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-2"></i>Uploading…';
      status.textContent = 'Uploading your bill and saving its consumption details…';

      try {
        const result = await backendRequest(`/actual-bills/${encodeURIComponent(houseId)}`, {
          method: 'POST',
          body: formData
        });
        const saved = result.bill || {};
        status.textContent = `Bill #${saved.bill_id || ''} uploaded successfully. Loading the comparison…`;
        form.reset();
        await loadActualBillHistory();
        showToast('Actual electricity bill uploaded successfully.');
      } catch (error) {
        status.textContent = `Upload failed: ${error.message}`;
        showToast(`Bill upload failed: ${error.message}`);
      } finally {
        button.disabled = false;
        button.innerHTML = '<i class="fa-solid fa-cloud-arrow-up mr-2"></i>Upload Bill & Compare';
      }
    }

    // Bill amounts are calculated only by the backend tariff calculator.
    // This keeps the home dashboard and forecast page on the same tariff rules.
    async function recalculateAll() {
      const list = getActiveAppliances();
      const seasonMult = parseFloat(document.getElementById('seasonSelector').value) || 1.0;

      let dailyKwh = 0;
      let totalWatts = 0;
      const slotTotals = { Morning: 0, Afternoon: 0, Evening: 0, Night: 0 };

      list.forEach(item => {
        const itemDailyKwh = ((item.power_rating_watts * item.quantity * item.daily_usage_hours) / 1000) * seasonMult;
        dailyKwh += itemDailyKwh;
        totalWatts += item.power_rating_watts * item.quantity;
        slotTotals[item.schedule] = (slotTotals[item.schedule] || 0) + itemDailyKwh;
      });

      const monthlyKwh = dailyKwh * 30;
      const requestId = ++billEstimateRequestId;
      let serverBill;
      try {
        serverBill = await backendRequest('/bill-estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            monthly_units: monthlyKwh,
            connected_load_kw: totalWatts / 1000
          })
        });
      } catch (error) {
        if (requestId !== billEstimateRequestId) return;
        document.getElementById('heroBill').textContent = '—';
        document.getElementById('kpiMonthlyBill').textContent = '—';
        const billAmount = document.getElementById('billingCurrentAmount');
        if (billAmount) billAmount.textContent = '—';
        document.getElementById('billBreakdownContent').innerHTML =
          `<p class="text-sm text-rose-700">Bill estimate unavailable. Check that the Vidyut Sanket backend is running. ${error.message}</p>`;
        renderApplianceTable(list, seasonMult, 0, monthlyKwh);
        renderComparisonTable(slotTotals);
        updateCharts(list, slotTotals, dailyKwh);
        updateInsights(list, dailyKwh, monthlyKwh, 0);
        return;
      }
      if (requestId !== billEstimateRequestId) return;

      const billData = {
        total: Number(serverBill.estimated_bill || 0),
        cost1: Number(serverBill.energy_charge || 0),
        fixedCharge: Number(serverBill.fixed_charge || 0),
        fixedRate: Number(serverBill.fixed_charge_rate_per_kw || 0),
        customerCharge: Number(serverBill.customer_charge || 0),
        notice: serverBill.notice || '',
        tariffSchedule: serverBill.tariff_schedule || ''
      };

      document.getElementById('heroUnits').textContent = `${monthlyKwh.toFixed(1)} kWh`;
      document.getElementById('heroBill').textContent = `₹${billData.total.toLocaleString('en-IN', {maximumFractionDigits: 2})}`;
      document.getElementById('kpiDailyKwh').textContent = `${dailyKwh.toFixed(2)} kWh`;
      document.getElementById('kpiDailyWatts').textContent = `${Math.round(dailyKwh * 1000).toLocaleString()} Wh / day (${list.length} items)`;
      document.getElementById('kpiMonthlyKwh').textContent = `${monthlyKwh.toFixed(1)} kWh`;
      document.getElementById('kpiForecastNote').textContent = `Based on ${dailyKwh.toFixed(2)} kWh/day × 30 days`;
      document.getElementById('kpiMonthlyBill').textContent = `₹${billData.total.toLocaleString('en-IN', {maximumFractionDigits: 2})}`;
      const billAmount = document.getElementById('billingCurrentAmount');
      if (billAmount) billAmount.textContent = `₹${billData.total.toLocaleString('en-IN', {maximumFractionDigits: 2})}`;
      const billUnits = document.getElementById('billingCurrentUnits');
      if (billUnits) billUnits.textContent = `${monthlyKwh.toFixed(1)} kWh`;
      const billCount = document.getElementById('billingApplianceCount');
      if (billCount) billCount.textContent = String(list.length);

      const sortedSlots = Object.entries(slotTotals).sort((a, b) => b[1] - a[1]);
      if (dailyKwh > 0) {
        document.getElementById('kpiPeakWindow').textContent = `${sortedSlots[0][0]} (${sortedSlots[0][1].toFixed(2)} kWh)`;
        document.getElementById('kpiLowWindow').textContent = `Lowest usage: ${sortedSlots[sortedSlots.length - 1][0]} (${sortedSlots[sortedSlots.length - 1][1].toFixed(2)} kWh)`;
        document.getElementById('smartAlertText').innerHTML = `<strong>Peak Alert:</strong> Highest demand occurs in the <strong>${sortedSlots[0][0]}</strong> (${sortedSlots[0][1].toFixed(2)} kWh/day). Shifting heavy loads like Geyser or Washing Machine to <strong>${sortedSlots[sortedSlots.length - 1][0]}</strong> off-peak hours can cut peak strain by ~14%.`;
      } else {
        document.getElementById('kpiPeakWindow').textContent = '—';
        document.getElementById('kpiLowWindow').textContent = 'Lowest usage: —';
      }

      document.getElementById('billBreakdownContent').innerHTML = `
        <div class="grid sm:grid-cols-2 gap-4">
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <div class="font-bold text-slate-900 mb-1">1. 30-Day Monthly Projection</div>
            <p class="text-xs text-slate-600">Daily estimate: <strong>${dailyKwh.toFixed(2)} kWh</strong> × 30 days = <strong>${monthlyKwh.toFixed(1)} kWh</strong> projected monthly units.</p>
          </div>
          <div class="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <div class="font-bold text-slate-900 mb-1">2. ${billData.tariffSchedule}</div>
            <ul class="text-xs text-slate-600 space-y-0.5">
              <li>• Slab-based energy charge: <strong>₹${billData.cost1.toFixed(2)}</strong></li>
              <li>• Estimated fixed charge (${billData.fixedRate.toFixed(2)} / kW × appliance connected load): <strong>₹${billData.fixedCharge.toFixed(2)}</strong></li>
              <li>• Customer charge: <strong>₹${billData.customerCharge.toFixed(2)}</strong></li>
              <li>• Electricity duty: <strong>Not included (varies by applicable order)</strong></li>
              <li>• FSA/FCA: <strong>Not included (varies by billing period)</strong></li>
              <li class="pt-1">• Estimated total: <strong>₹${billData.total.toLocaleString('en-IN', {maximumFractionDigits: 2})}</strong></li>
            </ul>
            <p class="mt-2 text-[11px] text-slate-500">${billData.notice}</p>
          </div>
        </div>
      `;

      const recKw = Math.max(1, Math.ceil(monthlyKwh / 120));
      const solarOffset = Math.round(billData.total * 0.68);
      document.getElementById('solarKw').textContent = `${recKw}.0 kW Rooftop`;
      document.getElementById('solarSavings').textContent = `₹${solarOffset.toLocaleString('en-IN')} / mo`;

      renderApplianceTable(list, seasonMult, billData.total, monthlyKwh);
      renderComparisonTable(slotTotals);
      updateCharts(list, slotTotals, dailyKwh);
      updateInsights(list, dailyKwh, monthlyKwh, billData.total);
      // Registered users see the saved-usage projection; guest mode keeps the local preview.
      if (backendAccessToken && appState.activeHouseId !== 'guest') refreshMonthlyUsage();
      else { latestMonthlyUsage = null; }
    }

    function renderApplianceTable(list, seasonMult, totalBill, monthlyKwh) {
      const tbody = document.getElementById('applianceTableBody');
      if (list.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-xs text-slate-400">No appliances added yet. Add an appliance on the left to start predicting your bill.</td></tr>`;
        return;
      }
      tbody.innerHTML = list.map(item => {
        const dKwh = ((item.power_rating_watts * item.quantity * item.daily_usage_hours) / 1000) * seasonMult;
        const mKwh = dKwh * 30;
        const estCost = monthlyKwh > 0 ? Math.round((mKwh / monthlyKwh) * totalBill) : 0;
        return `
          <tr class="hover:bg-slate-50/80">
            <td class="py-2.5 pr-3 font-bold text-slate-800">${item.appliance_name}</td>
            <td class="py-2.5 px-2 text-xs text-slate-600">${item.power_rating_watts}W × ${item.quantity} (${item.daily_usage_hours}h)</td>
            <td class="py-2.5 px-2"><span class="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-xs font-semibold">${item.schedule}</span></td>
            <td class="py-2.5 px-2 font-bold text-emerald-700">${dKwh.toFixed(2)} kWh</td>
            <td class="py-2.5 px-2 font-bold text-slate-900">₹${estCost}</td>
            <td class="py-2.5 pl-2 text-right">
              <button onclick="deleteAppliance('${item.id}')" class="text-rose-500 hover:text-rose-700 text-xs font-bold px-2 py-1">Remove</button>
            </td>
          </tr>
        `;
      }).join('');
    }

    function renderComparisonTable(slotTotals) {
      const tbody = document.getElementById('comparisonTableBody');
      const windows = [
        { label: 'Morning (6 AM – 12 PM)', key: 'Morning', factor: 0.94 },
        { label: 'Afternoon (12 PM – 5 PM)', key: 'Afternoon', factor: 1.05 },
        { label: 'Evening (5 PM – 10 PM)', key: 'Evening', factor: 0.98 },
        { label: 'Night (10 PM – 6 AM)', key: 'Night', factor: 1.02 }
      ];
      tbody.innerHTML = windows.map(w => {
        const todayVal = slotTotals[w.key] || 0;
        const yesterdayVal = todayVal * w.factor;
        const tomorrowVal = todayVal * (appState.wheelTargetPct > 0 ? (1 - appState.wheelTargetPct / 100) : 0.97);
        const diff = todayVal - yesterdayVal;
        const badge = diff <= 0
          ? `<span class="text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full text-xs font-bold">Optimal</span>`
          : `<span class="text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full text-xs font-bold">+${diff.toFixed(2)} kWh</span>`;
        return `
          <tr>
            <td class="p-3 font-bold text-slate-800">${w.label}</td>
            <td class="p-3 text-slate-600">${yesterdayVal.toFixed(2)} kWh</td>
            <td class="p-3 font-bold text-slate-900">${todayVal.toFixed(2)} kWh</td>
            <td class="p-3 font-bold text-emerald-700">${tomorrowVal.toFixed(2)} kWh</td>
            <td class="p-3">${badge}</td>
          </tr>
        `;
      }).join('');
    }

    function setChartTimeframe(tf) {
      currentTimeframe = tf;
      document.querySelectorAll('.tf-btn').forEach(btn => {
        btn.classList.remove('bg-white', 'text-slate-900', 'shadow-sm');
        btn.classList.add('text-slate-600');
      });
      const activeBtn = document.getElementById('tf-' + tf);
      activeBtn.classList.add('bg-white', 'text-slate-900', 'shadow-sm');
      activeBtn.classList.remove('text-slate-600');
      recalculateAll();
    }

    function updateCharts(list, slotTotals, dailyKwh) {
      const lang=localStorage.getItem('volt_language')||'en'; const chartWords={te:{'6–8 AM':'ఉ. 6–8','8–9 AM':'ఉ. 8–9','9 AM–12 PM':'ఉ. 9–మ. 12','12–3 PM':'మ. 12–3','3–5 PM':'మ. 3–5','5–8 PM':'సా. 5–8','8–10 PM':'రా. 8–10','10 PM–6 AM':'రా. 10–ఉ. 6','Morning':'ఉదయం','Afternoon':'మధ్యాహ్నం','Evening':'సాయంత్రం','Night':'రాత్రి','Mon':'సోమ','Tue':'మంగళ','Wed':'బుధ','Thu':'గురు','Fri':'శుక్ర','Sat':'శని','Sun':'ఆది','Week 1':'వారం 1','Week 2':'వారం 2','Week 3':'వారం 3','Week 4 (projected)':'వారం 4 (అంచనా)','Time of day':'రోజులో సమయం','Time period':'సమయ విభాగం','Day':'రోజు','Month segment':'నెల భాగం','Energy consumption (kWh)':'విద్యుత్ వినియోగం (kWh)','Energy (kWh/day)':'విద్యుత్ (kWh/రోజు)','Estimated energy':'అంచనా విద్యుత్ వినియోగం','Daily consumption':'రోజువారీ వినియోగం'},hi:{'6–8 AM':'सु. 6–8','8–9 AM':'सु. 8–9','9 AM–12 PM':'सु. 9–दो. 12','12–3 PM':'दो. 12–3','3–5 PM':'दो. 3–5','5–8 PM':'शा. 5–8','8–10 PM':'रा. 8–10','10 PM–6 AM':'रा. 10–सु. 6','Morning':'सुबह','Afternoon':'दोपहर','Evening':'शाम','Night':'रात','Mon':'सोम','Tue':'मंगल','Wed':'बुध','Thu':'गुरु','Fri':'शुक्र','Sat':'शनि','Sun':'रवि','Week 1':'सप्ताह 1','Week 2':'सप्ताह 2','Week 3':'सप्ताह 3','Week 4 (projected)':'सप्ताह 4 (अनुमान)','Time of day':'दिन का समय','Time period':'समय अवधि','Day':'दिन','Month segment':'महीने का भाग','Energy consumption (kWh)':'बिजली की खपत (kWh)','Energy (kWh/day)':'बिजली (kWh/दिन)','Estimated energy':'अनुमानित बिजली खपत','Daily consumption':'दैनिक खपत'}}; const cw=chartWords[lang]||{};
      const canvas1 = document.getElementById('timeConsumptionChart');
      const canvas2 = document.getElementById('applianceShareChart');
      const ctx1 = canvas1.getContext('2d');
      Chart.defaults.font.family="'Plus Jakarta Sans', sans-serif"; Chart.defaults.font.size=13; Chart.defaults.color='#f1f5f9';
      const ctx2 = canvas2.getContext('2d');

      let labels = [];
      let dataPoints = [];
      if (currentTimeframe === 'hourly') {
        labels = ['6–8 AM','8–9 AM','9 AM–12 PM','12–3 PM','3–5 PM','5–8 PM','8–10 PM','10 PM–6 AM'];
        dataPoints = [slotTotals.Morning*.35,slotTotals.Morning*.40,slotTotals.Morning*.25,slotTotals.Afternoon*.55,slotTotals.Afternoon*.45,slotTotals.Evening*.55,slotTotals.Evening*.45,slotTotals.Night];
      } else if (currentTimeframe === 'daily') {
        labels = ['Morning','Afternoon','Evening','Night'];
        dataPoints = [slotTotals.Morning,slotTotals.Afternoon,slotTotals.Evening,slotTotals.Night];
      } else if (currentTimeframe === 'weekly') {
        labels = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
        dataPoints = [0.95,1.00,.98,1.02,1.06,1.18,1.15].map(m=>dailyKwh*m);
      } else {
        labels = ['Week 1','Week 2','Week 3','Week 4 (projected)'];
        dataPoints = [7.1,7.3,6.9,8.7].map(d=>dailyKwh*d);
      }
      labels=labels.map(v=>cw[v]||v); dataPoints = dataPoints.map(v=>+Number(v||0).toFixed(2));

      if (timeChart) timeChart.destroy();
      timeChart = new Chart(ctx1, {
        type:'line',
        data:{labels,datasets:[{
          label:cw['Estimated energy']||'Estimated energy',data:dataPoints,borderColor:'#34d399',backgroundColor:'rgba(52,211,153,.16)',
          fill:true,tension:.32,borderWidth:3,pointRadius:5,pointHoverRadius:8,pointBackgroundColor:'#a7f3d0',pointBorderColor:'#064e3b',pointBorderWidth:2
        }]},
        options:{responsive:true,maintainAspectRatio:false,interaction:{mode:'index',intersect:false},
          plugins:{legend:{display:false},tooltip:{backgroundColor:'#071827',titleColor:'#fff',bodyColor:'#dbeafe',padding:12,displayColors:false,callbacks:{label:c=>` ${c.parsed.y.toFixed(2)} kWh`}}},
          scales:{x:{title:{display:true,text:cw[currentTimeframe==='hourly'?'Time of day':currentTimeframe==='daily'?'Time period':currentTimeframe==='weekly'?'Day':'Month segment']||(currentTimeframe==='hourly'?'Time of day':currentTimeframe==='daily'?'Time period':currentTimeframe==='weekly'?'Day':'Month segment'),color:'#cbd5e1',font:{weight:'bold',size:14}},grid:{color:'rgba(148,163,184,.18)'},ticks:{color:'#f1f5f9',maxRotation:0,autoSkip:false,font:{size:13,weight:'600'},padding:8}},
            y:{beginAtZero:true,title:{display:true,text:cw['Energy consumption (kWh)']||'Energy consumption (kWh)',color:'#cbd5e1',font:{weight:'bold',size:14}},grid:{color:'rgba(148,163,184,.22)'},ticks:{color:'#f1f5f9',font:{size:13,weight:'600'},callback:v=>`${v} kWh`,padding:9}}}
        }
      });

      const ranked = list.map(a=>({name:a.appliance_name.split('(')[0].trim(),value:+((a.power_rating_watts*a.quantity*a.daily_usage_hours)/1000).toFixed(2)})).sort((a,b)=>b.value-a.value);
      const chartHeight = Math.max(260, ranked.length*34+55);
      const wrap = canvas2.parentElement;
      wrap.style.height = `${chartHeight}px`;
      canvas2.height = chartHeight;
      if (shareChart) shareChart.destroy();
      shareChart = new Chart(ctx2, {
        type:'bar',
        data:{labels:ranked.length?ranked.map(a=>a.name):[trPage('No appliances')],datasets:[{label:cw['Daily consumption']||'Daily consumption',data:ranked.length?ranked.map(a=>a.value):[0],backgroundColor:ranked.map((_,i)=>['#34d399','#38bdf8','#fbbf24','#a78bfa','#fb7185','#2dd4bf'][i%6]),borderRadius:7,barThickness:19}]},
        options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,
          plugins:{legend:{display:false},tooltip:{backgroundColor:'#071827',titleColor:'#fff',bodyColor:'#dbeafe',padding:11,callbacks:{label:c=>` ${c.parsed.x.toFixed(2)} kWh/day`}}},
          scales:{x:{beginAtZero:true,title:{display:true,text:cw['Energy (kWh/day)']||'Energy (kWh/day)',color:'#f1f5f9',font:{weight:'bold',size:14}},grid:{color:'rgba(148,163,184,.2)'},ticks:{color:'#f8fafc',font:{size:13,weight:'700'},callback:v=>`${v} kWh`,padding:8}},
            y:{grid:{display:false},ticks:{color:'#f8fafc',font:{size:13,weight:'700'},autoSkip:false,padding:8}}}
        }
      });
    }

    // Backend-backed registration, login and multi-house management.
    async function openRegisterModal(mode) {
      if(backendAccessToken && !appState.account){
        try{
          const me=await backendRequest('/me');
          appState.houses=(me.houses||[]).map(item=>({id:item.houseid,houseId:item.houseid,name:`Home ${item.houseid}`,type:'Home',city:'',owner:me.username,created_at:new Date().toISOString()}));
          appState.account={userId:me.username,userName:me.username,backendUserId:me.user_id,houses:appState.houses.map(h=>h.id)};
          appState.activeHouseId=me.houseid||appState.houses[0]?.id||'guest';
          persistState();
        }catch(error){
          console.warn('Saved login session is no longer valid:',error);
          backendAccessToken='';localStorage.removeItem(BACKEND_TOKEN_KEY);updateLoginButtonState();
        }
      }
      const adding = mode === 'add' && Boolean(backendAccessToken);
      document.getElementById('registerModalTitle').textContent = adding ? 'Add Another House' : 'Create Vidyut Sanket Account & Save House';
      // Clear previous house details each time the modal opens.
      document.getElementById('regHouseName').value = '';
      document.getElementById('regHouseType').selectedIndex = 0;
      document.getElementById('regHouseCity').value = '';
      document.getElementById('regHouseId').value='H-'+Date.now().toString(36).toUpperCase();
      document.getElementById('regOwnerName').value = backendAccessToken ? (appState.account?.userName || '') : '';
      document.getElementById('regOwnerName').readOnly = Boolean(backendAccessToken);
      document.getElementById('regPassword').required = !backendAccessToken;
      document.getElementById('registrationPasswordGroup').classList.toggle('hidden', Boolean(backendAccessToken));
      document.getElementById('regPassword').value = '';
      document.getElementById('registerModalDescription').textContent = adding
        ? 'Enter the details for your new house. Your Vidyut Sanket account will stay the same.'
        : 'Create a Vidyut Sanket account to save your first forecast and appliance inputs in the database. Use your username and password to sign in on another device.';
      document.getElementById('registerHouseSubmit').textContent = adding ? 'Add House to My Account' : 'Create Account & Save Forecast';
      document.getElementById('registerModal').classList.remove('hidden');
    }
    function closeRegisterModal() { document.getElementById('registerModal').classList.add('hidden'); }

    async function handleRegisterHouse(e) {
      e.preventDefault();
      const name=document.getElementById('regHouseName').value.trim();
      const type=document.getElementById('regHouseType').value;
      const city=document.getElementById('regHouseCity').value.trim();
      const username=document.getElementById('regOwnerName').value.trim();
      const password=document.getElementById('regPassword').value;
      const newHouseId=document.getElementById('regHouseId').value || 'H-'+Date.now().toString(36).toUpperCase();
      const submit=e.submitter || document.querySelector('#registerModal button[type="submit"]');
      if(submit)submit.disabled=true;
      try {
        if(backendAccessToken){
          await backendRequest('/houses',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({houseid:newHouseId})});
          appState.houses.push({id:newHouseId,houseId:newHouseId,name,type,city,owner:appState.account?.userName||username,created_at:new Date().toISOString()});
          appState.activeHouseId=newHouseId;
          appState.account.houses=[...(appState.account.houses||[]),newHouseId];
          persistState();closeRegisterModal();renderHouseSelector();recalculateAll();
          showToast('New house created and linked to your Vidyut Sanket account. Add appliances to this house to generate and save forecasts.');
          return;
        }
        if(username.length<3 || username.length>100) throw new Error('Username must contain 3–100 characters.');
        if(password.length<8) throw new Error('Password must contain at least 8 characters.');
        if(!getActiveAppliances().length) throw new Error('Add at least one appliance before creating your account so the first forecast can be saved.');
        const forecast=await runBackendForecast();
        if(!forecast?.forecast_token) throw new Error('Could not generate a forecast. Please resolve the forecast error and try again.');
        const appliancesToAttach=[...getActiveAppliances()];
        const data=await backendRequest('/register-and-save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({forecast_token:forecast.forecast_token,houseid:newHouseId,uname:username,password})});
        backendAccessToken=data.access_token;
        localStorage.setItem(BACKEND_TOKEN_KEY,backendAccessToken);
        updateLoginButtonState();
        appState.appliances=appliancesToAttach.map((g,index)=>({...g,id:'app_'+Date.now()+'_'+index,house_id:newHouseId}));
        guestAppliances=[];
        appState.houses=[{id:newHouseId,houseId:newHouseId,name,type,city,owner:username,created_at:new Date().toISOString()}];
        appState.activeHouseId=newHouseId;
        appState.account={userId:username,userName:username,backendUserId:data.user_id,houses:[newHouseId]};
        persistState();closeRegisterModal();renderHouseSelector();refreshFeatureLocks();recalculateAll();
        document.getElementById('credentialsSummary').innerHTML=`<div><span class="text-slate-400">Username</span><br><b>${username}</b></div><div><span class="text-slate-400">House Name</span><br><b>${name}</b></div><div><span class="text-slate-400">House ID</span><br><b>${newHouseId}</b></div><div class="text-emerald-300">Your first forecast and appliance inputs have been saved to the Vidyut Sanket database.</div>`;
        document.getElementById('credentialsModal').classList.remove('hidden');
        loadForecastHistory();
      } catch(error) {
        console.error('Registration error:',error);
        showToast(`Registration failed: ${error.message}`);
      } finally { if(submit)submit.disabled=false; }
    }
    function closeCredentialsModal(){document.getElementById('credentialsModal').classList.add('hidden');}
    function updateLoginButtonState(){
      const button=document.getElementById('loginSyncButton');
      if(button)button.textContent=backendAccessToken?'Logout':'Login / Sync Homes';
    }
    function handleLoginButtonClick(){
      if(backendAccessToken){
        backendAccessToken='';
        localStorage.removeItem(BACKEND_TOKEN_KEY);
        appState.account=null;
        persistState();
        closeLoginModal();
        updateLoginButtonState();
        showToast('Logged out. Your saved houses and database records have not been deleted.');
        return;
      }
      openLoginModal();
    }
    function openLoginModal(){document.getElementById('loginModal').classList.remove('hidden');}
    function closeLoginModal(){document.getElementById('loginModal').classList.add('hidden');}

    async function loginLocalAccount(){
      const username=document.getElementById('loginUserId').value.trim();
      const password=document.getElementById('loginPassword').value;
      if(!username||!password){showToast('Enter your username and password.');return;}
      try{
        const form=new URLSearchParams();form.set('username',username);form.set('password',password);
        const login=await backendRequest('/login',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:form.toString()});
        backendAccessToken=login.access_token;localStorage.setItem(BACKEND_TOKEN_KEY,backendAccessToken);updateLoginButtonState();
        const me=await backendRequest('/me');
        const localHouses=appState.houses||[];
        appState.houses=(me.houses||[]).map(item=>{
          const id=item.houseid;const old=localHouses.find(h=>h.id===id);
          return old||{id,houseId:id,name:`Home ${id}`,type:'Home',city:'',owner:me.username,created_at:new Date().toISOString()};
        });
        const allowed=new Set(appState.houses.map(h=>h.id));
        appState.appliances=(appState.appliances||[]).filter(a=>allowed.has(a.house_id));
        appState.consumption_logs=(appState.consumption_logs||[]).filter(a=>allowed.has(a.house_id));
        appState.account={userId:me.username,userName:me.username,backendUserId:me.user_id,houses:[...allowed]};
        appState.activeHouseId=me.houseid||appState.houses[0]?.id||'guest';
        persistState();closeLoginModal();renderHouseSelector();refreshFeatureLocks();recalculateAll();
        let savedCount=0;
        for(const house of appState.houses){
          try{const rows=await backendRequest(`/predictions/${encodeURIComponent(house.id)}`);savedCount+=rows.length;}catch(err){console.warn('Could not load prediction history for',house.id,err);}
        }
        showToast(`Logged in successfully. ${appState.houses.length} house(s) linked; ${savedCount} saved prediction(s) found in the database.`);
        loadForecastHistory();
        await refreshMonthlyUsage();
        await loadActualBillHistory();
      }catch(error){console.error('Login error:',error);showToast(`Login failed: ${error.message}`);}
    }
    async function openAddHouseFromPage(){
      if(!backendAccessToken){showToast('Log in first to add another house to your account.');openLoginModal();return;}
      await openRegisterModal('add');
    }

    async function loadHousesPage(){
      const status=document.getElementById('housesLoadStatus');
      const list=document.getElementById('housesList');
      if(!status||!list)return;
      if(!backendAccessToken){
        status.textContent='Login required';
        document.getElementById('housesTotalCount').textContent=String(appState.houses.length);
        document.getElementById('housesActiveName').textContent='Guest mode';
        document.getElementById('housesAccountName').textContent='Not logged in';
        list.innerHTML='<div class="md:col-span-2 rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">Please log in with your Vidyut Sanket username and password to retrieve your registered houses from the database. <button onclick="openLoginModal()" class="ml-1 font-extrabold underline">Login now</button></div>';
        return;
      }
      status.textContent='Syncing with Vidyut Sanket database…';
      list.innerHTML='<div class="md:col-span-2 text-sm text-slate-500">Loading houses from your account…</div>';
      try{
        const me=await backendRequest('/me');
        const previous=appState.houses||[];
        appState.houses=(me.houses||[]).map(item=>{
          const id=item.houseid;
          const old=previous.find(h=>h.id===id);
          return old||{id,houseId:id,name:`Home ${id}`,type:'Home',city:'',owner:me.username,created_at:new Date().toISOString()};
        });
        appState.account={...(appState.account||{}),userId:me.username,userName:me.username,backendUserId:me.user_id,houses:appState.houses.map(h=>h.id)};
        if(!appState.houses.some(h=>h.id===appState.activeHouseId))appState.activeHouseId=me.houseid||appState.houses[0]?.id||'guest';
        persistState();renderHouseSelector();
        document.getElementById('housesTotalCount').textContent=String(appState.houses.length);
        document.getElementById('housesAccountName').textContent=me.username||'Logged in';
        const active=appState.houses.find(h=>h.id===appState.activeHouseId);
        document.getElementById('housesActiveName').textContent=active?.name||'—';
        if(!appState.houses.length){
          list.innerHTML='<div class="md:col-span-2 rounded-xl border border-slate-200 bg-slate-50 p-5 text-sm text-slate-600">No houses are linked to this account yet. Use Add House to create one.</div>';
        }else{
          list.innerHTML=appState.houses.map(h=>{
            const selected=h.id===appState.activeHouseId;
            return `<article class="rounded-2xl border ${selected?'border-emerald-400 bg-emerald-50':'border-slate-200 bg-slate-50'} p-5">
              <div class="flex items-start justify-between gap-3"><div class="min-w-0"><div class="flex items-center gap-2"><i class="fa-solid fa-house text-emerald-700"></i><h4 class="font-extrabold text-slate-900 break-words">${escapeHistoryText(h.name||('Home '+h.id))}</h4></div><p class="text-xs text-slate-500 mt-2">House ID: <span class="font-bold text-slate-700">${escapeHistoryText(h.id)}</span></p><p class="text-xs text-slate-500 mt-1">${escapeHistoryText([h.type,h.city].filter(Boolean).join(' · ')||'Registered house')}</p></div>${selected?'<span class="shrink-0 rounded-full bg-emerald-200 px-2.5 py-1 text-[10px] font-extrabold uppercase text-emerald-900">Active</span>':''}</div>
              <button onclick="selectHouseFromPage('${encodeURIComponent(h.id)}')" ${selected?'disabled':''} class="mt-5 w-full rounded-xl ${selected?'bg-slate-200 text-slate-500':'bg-slate-900 text-white hover:bg-emerald-700'} px-4 py-2.5 text-sm font-bold">${selected?'Currently Selected':'Switch to This House'}</button>
            </article>`;
          }).join('');
        }
        status.textContent=`${appState.houses.length} house(s) synced from the database.`;
      }catch(error){
        console.error('House list error:',error);
        status.textContent=`Could not load houses: ${error.message}`;
        list.innerHTML='<div class="md:col-span-2 rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">Could not retrieve your houses. Check that the backend is running and your login session is valid.</div>';
      }
    }

    function selectHouseFromPage(encodedHouseId){
      const houseId=decodeURIComponent(encodedHouseId);
      if(!appState.houses.some(h=>h.id===houseId))return;
      switchHouse(houseId);
      loadHousesPage();
      showToast(`Active house changed to ${houseId}.`);
    }

    function removeActiveHouse(){const h=appState.houses.find(x=>x.id===appState.activeHouseId);if(!h)return;if(!confirm(`Remove ${h.name}? Its saved appliance data will also be deleted from this browser.`))return;appState.houses=appState.houses.filter(x=>x.id!==h.id);appState.appliances=appState.appliances.filter(x=>x.house_id!==h.id);appState.consumption_logs=appState.consumption_logs.filter(x=>x.house_id!==h.id);if(appState.account)appState.account.houses=appState.account.houses.filter(id=>id!==h.id);appState.activeHouseId=appState.houses[0]?.id||'guest';persistState();renderHouseSelector();recalculateAll();showToast('House removed.');}


    function renderHouseSelector() {
      if(typeof refreshFeatureLocks==='function') refreshFeatureLocks();
      const sel = document.getElementById('houseSelector');
      const guestBanner = document.getElementById('guestBanner');
      const heroBadge = document.getElementById('heroModeBadge');
      const primaryBtn = document.getElementById('primaryHouseBtn');
      const forecastSaveLabel=document.getElementById('forecastSaveLabel');
      if(forecastSaveLabel) forecastSaveLabel.textContent=appState.houses.length?'Add Another House':'Save House';
      const addAnotherBtn = document.getElementById('addAnotherHouseBtn');
      const gatedTag = document.getElementById('gatedTagHistory');

      if (appState.houses.length === 0) {
        sel.innerHTML = `<option value="guest">None (Guest Mode)</option>`;
        sel.value = 'guest';
        guestBanner.classList.remove('hidden');
        heroBadge.textContent = 'Guest Try-Now Mode';
        primaryBtn.classList.remove('hidden');
        addAnotherBtn.classList.add('hidden');
        gatedTag.innerHTML = `<i class="fa-solid fa-lock mr-1"></i> Register to Save Historical Logs`;
      } else {
        sel.innerHTML = appState.houses.map(h => `<option value="${h.id}">${h.name} (${h.city})</option>`).join('');
        sel.value = appState.activeHouseId; if(!appState.houses.some(h=>h.id===sel.value)) sel.value=appState.houses[0]?.id||'guest';
        guestBanner.classList.add('hidden');
        heroBadge.textContent = 'Registered • Auto-Saved';
        heroBadge.className = 'text-xs px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-semibold';
        primaryBtn.classList.add('hidden');
        addAnotherBtn.classList.remove('hidden');
        addAnotherBtn.classList.add('flex');
        gatedTag.innerHTML = `<i class="fa-solid fa-check-circle text-emerald-600 mr-1"></i> Historical Baseline Synced`;
      }
    }

    function switchHouse(houseId) {
      appState.activeHouseId = houseId;
      latestBackendForecast = null;
      persistState();
      recalculateAll();
      loadForecastHistory();
      refreshMonthlyUsage();
      loadActualBillHistory();
    }

    function requireRegistrationAction(actionType) {
      if (appState.houses.length === 0) {
        showToast('Register your house first to unlock full Pro reports & Solar ROI!');
        openRegisterModal('save');
        return;
      }
      if (actionType === 'exportSolar') {
        showToast('Solar Net-Metering & Payback Report generated for your active house!');
      } else {
        showToast('Appliance Efficiency Audit & Badges exported!');
      }
    }

    function toggleBillBreakdown() {
      document.getElementById('billBreakdownPanel').classList.toggle('hidden');
    }

    // Live Snapshot Pop-up
    function openSnapshotPopup() {
      const list = getActiveAppliances();
      let totalWatts = 0;
      let dailyKwh = 0;
      let highest = { name: 'None added yet', kwh: 0 };

      list.forEach(item => {
        const kwh = (item.power_rating_watts * item.quantity * item.daily_usage_hours) / 1000;
        dailyKwh += kwh;
        totalWatts += item.power_rating_watts * item.quantity;
        if (kwh > highest.kwh) highest = { name: `${item.appliance_name} (${kwh.toFixed(2)} kWh/day)`, kwh };
      });

      const activeHouse = appState.houses.find(h => h.id === appState.activeHouseId);
      document.getElementById('snapHouseLabel').textContent = activeHouse ? activeHouse.name : 'Active Home: None (Guest)';
      document.getElementById('snapWattsNow').textContent = `${Math.round(totalWatts).toLocaleString()} W connected load`;
      document.getElementById('snapUnitsNow').textContent = `${dailyKwh.toFixed(2)} kWh/day`;
      document.getElementById('snapMonthlyKwh').textContent = `${(dailyKwh*30).toFixed(1)} kWh`;
      document.getElementById('snapMonthlyBill').textContent = document.getElementById('kpiMonthlyBill').textContent;
      const slots={Morning:0,Afternoon:0,Evening:0,Night:0}; list.forEach(a=>slots[a.schedule]=(slots[a.schedule]||0)+(a.power_rating_watts*a.quantity*a.daily_usage_hours/1000));
      document.getElementById('snapPeakWindow').textContent=Object.entries(slots).sort((a,b)=>b[1]-a[1])[0]?.[0]||'—';
      document.getElementById('snapDayDate').textContent=new Date().toLocaleDateString(undefined,{weekday:'long',month:'short',day:'numeric',year:'numeric'});
      document.getElementById('snapHighestAppliance').textContent = highest.name;
      document.getElementById('snapshotModal').classList.remove('hidden');
    }
    function closeSnapshotPopup() {
      document.getElementById('snapshotModal').classList.add('hidden');
    }

    // Interactive Spin-to-Save Wheel
    const wheelSegments = [
      { label: 'Save 5%', pct: 5, color: '#10b981' },
      { label: 'Save 10%', pct: 10, color: '#0ea5e9' },
      { label: 'Save 15%', pct: 15, color: '#f59e0b' },
      { label: 'Save 5%', pct: 5, color: '#6366f1' },
      { label: 'Save 10%', pct: 10, color: '#ec4899' },
      { label: 'Save 15%', pct: 15, color: '#14b8a6' }
    ];

    function drawSpinWheel() {
      const canvas = document.getElementById('spinWheelCanvas');
      const ctx = canvas.getContext('2d');
      const arc = (2 * Math.PI) / wheelSegments.length;
      wheelSegments.forEach((seg, i) => {
        const angle = i * arc;
        ctx.beginPath();
        ctx.fillStyle = seg.color;
        ctx.moveTo(140, 140);
        ctx.arc(140, 140, 136, angle, angle + arc);
        ctx.fill();

        ctx.save();
        ctx.translate(140, 140);
        ctx.rotate(angle + arc / 2);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 14px Plus Jakarta Sans, sans-serif';
        ctx.fillText(seg.label, 52, 5);
        ctx.restore();
      });
    }

    function spinPowerWheel() {
      const canvas = document.getElementById('spinWheelCanvas');
      if(document.getElementById('spinBtn').disabled)return;
      document.getElementById('spinBtn').disabled=true;
      const winningIdx=Math.floor(Math.random()*wheelSegments.length), segSize=360/wheelSegments.length;
      const targetAngle=360-(winningIdx*segSize+segSize/2)-90;
      const currentMod=((currentRotation%360)+360)%360;
      const delta=((targetAngle-currentMod)+360)%360;
      currentRotation += 1800 + delta;
      canvas.style.transform = `rotate(${currentRotation}deg)`;

      setTimeout(() => {
        const win = wheelSegments[winningIdx];
        appState.wheelTargetPct = win.pct;
        persistState();

        const billText = document.getElementById('kpiMonthlyBill').textContent.replace(/[₹,]/g, '');
        const currentBill = parseInt(billText, 10) || 0;
        const savedRupees = Math.round(currentBill * (win.pct / 100));

        document.getElementById('wheelTargetBadge').textContent = `Goal: ${win.pct}% Reduction`;
        document.getElementById('wheelHeadline').textContent = `You unlocked a ${win.pct}% Power-Saving Target (Est. ₹${savedRupees}/mo saved)!`;

        const list = getActiveAppliances();
        const topApp = list.length ? list.sort((a, b) => (b.power_rating_watts * b.daily_usage_hours) - (a.power_rating_watts * a.daily_usage_hours))[0].appliance_name : 'heavy appliances';

        const minutes=Math.max(15,Math.round(win.pct*3));
        document.getElementById('wheelRecommendations').innerHTML = `
          <li><strong>Step 1 — ${topApp}:</strong> Reduce its daily runtime by ${minutes} minutes. If it is an AC, use 24°C–26°C and a fan; if it is a geyser, shorten heating time.</li>
          <li><strong>Step 2 — Lighting:</strong> Turn off lights and fans whenever you leave an empty room; use daylight where possible.</li>
          <li><strong>Step 3 — Standby:</strong> Switch off the TV, set-top box and chargers at the socket when not in use.</li>
          <li><strong>Step 4 — Check:</strong> Revisit the appliance list tonight and compare your daily kWh with today’s baseline. These actions are a practical target, not a guaranteed measured ${win.pct}% reduction.</li>
        `;
        recalculateAll();
        document.getElementById('spinBtn').disabled=false;
      }, 4250);
    }

    // Daily quiz is the only way to complete a streak day.
    const quizBank=[
      {q:'When leaving an empty room, what should you do?',a:['Turn off lights and fan','Leave them running'],correct:0,tip:'Switch off lights and fans in empty rooms.'},
      {q:'What is a sensible AC setting for comfort and efficiency?',a:['18°C','24°C–26°C'],correct:1,tip:'Try 24°C–26°C and use a fan if comfortable.'},
      {q:'What should you do with chargers and devices not in use?',a:['Unplug or switch off at the socket','Keep them on standby all day'],correct:0,tip:'Avoid unnecessary standby consumption.'},
      {q:'How can you reduce refrigerator energy use?',a:['Open the door frequently','Keep the door closed and seals clean'],correct:1,tip:'Limit door openings and maintain door seals.'},
      {q:'Which lighting is generally more efficient?',a:['LED bulbs','Incandescent bulbs'],correct:0,tip:'Use LED lighting where practical.'}
    ];
    let activeQuiz=null;
    function buildTreeLeaves(){const g=document.getElementById('treeLeaves');if(!g)return;g.innerHTML='';for(let i=0;i<30;i++){const angle=(i*137.5)*Math.PI/180,r=18+Math.sqrt(i)*18,x=150+Math.cos(angle)*r,y=135+Math.sin(angle)*r;const c=document.createElementNS('http://www.w3.org/2000/svg','circle');c.setAttribute('cx',x);c.setAttribute('cy',y);c.setAttribute('r',i<8?12:10);c.setAttribute('fill','#64748b');c.setAttribute('class','tree-leaf');c.dataset.day=i+1;g.appendChild(c);}}
    function renderChallengeGrid(){const grid=document.getElementById('challengeGrid');if(!grid)return;const count=appState.challengeDays.length;grid.innerHTML=Array.from({length:30},(_,i)=>`<div class="h-7 rounded-md text-[10px] font-bold flex items-center justify-center ${i<count?'bg-emerald-500 text-slate-950':'bg-slate-700 text-slate-300'}">${i+1}</div>`).join('');document.getElementById('challengeStreakText').textContent=`${count} / 30 Days • ${appState.totalCompletedDays||0} total • ${(appState.totalCompletedDays||0)*50} XP`;document.getElementById('treeProgressLabel').textContent=`${count} / 30 days • ${Math.round(count/30*100)}%`;document.getElementById('treeProgressBar').style.width=(count/30*100)+'%';document.querySelectorAll('.tree-leaf').forEach((leaf,i)=>leaf.classList.toggle('grown',i<count));document.getElementById('dailyQuizBtn').disabled=appState.lastQuizDate===localDateKey();document.getElementById('dailyQuizBtn').textContent=document.getElementById('dailyQuizBtn').disabled?'Today completed ✓':'Take today’s energy quiz';const levels=Array.from({length:6},(_,i)=>{const days=(i+1)*30,unlocked=(appState.totalCompletedDays||0)>=days;return `<div class="rounded-lg p-2 ${unlocked?'bg-emerald-900 text-emerald-200':'bg-slate-800 text-slate-400'}">Level ${i+1}<br/><b>${days} Days</b><br/>${unlocked?'Unlocked':'Locked'}</div>`}).join('');document.getElementById('levelTracker').innerHTML=levels;}
    function openDailyQuiz(){if(appState.lastQuizDate===localDateKey()){showToast('You have already completed today’s quiz.');return;}activeQuiz=quizBank[Math.floor(Math.random()*quizBank.length)];document.getElementById('quizQuestion').textContent=activeQuiz.q;document.getElementById('quizFeedback').textContent='';document.getElementById('quizOptions').innerHTML=activeQuiz.a.map((a,i)=>`<label class="block rounded-lg bg-slate-800 p-3 text-sm"><input type="radio" name="dailyAnswer" value="${i}" class="mr-2">${a}</label>`).join('');document.getElementById('quizModal').classList.remove('hidden');}
    function closeDailyQuiz(){document.getElementById('quizModal').classList.add('hidden');}
    function localDateKey(d=new Date()){return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
    function submitDailyQuiz(){const chosen=document.querySelector('input[name="dailyAnswer"]:checked');if(!chosen){document.getElementById('quizFeedback').textContent='Choose an answer first.';return;}if(Number(chosen.value)!==activeQuiz.correct){document.getElementById('quizFeedback').textContent='Not quite — review the tip and try again.';return;}const today=localDateKey(),yesterday=localDateKey(new Date(Date.now()-86400000));if(appState.lastQuizDate&&appState.lastQuizDate!==yesterday&&appState.lastQuizDate!==today){appState.challengeDays=[];}if(appState.challengeDays.length>=30)appState.challengeDays=[];appState.lastQuizDate=today;appState.totalCompletedDays=(appState.totalCompletedDays||0)+1;appState.challengeDays.push(appState.challengeDays.length+1);persistState();closeDailyQuiz();renderChallengeGrid();showToast('Correct! +50 Eco-XP — '+activeQuiz.tip);if(appState.challengeDays.length===30&&!(appState.rewardedMilestones||[]).includes(appState.totalCompletedDays)){appState.rewardedMilestones=appState.rewardedMilestones||[];appState.rewardedMilestones.push(appState.totalCompletedDays);persistState();document.getElementById('treeRewardModal').classList.remove('hidden');}}

    function updateInsights(list,dailyKwh,monthlyKwh,bill){
      const cleanName=a=>a.appliance_name.split('(')[0].trim();
      const ranked=list.map(a=>({name:cleanName(a),value:+((a.power_rating_watts*a.quantity*a.daily_usage_hours)/1000).toFixed(2)})).sort((a,b)=>b.value-a.value);
      const applianceLabels=ranked.length?ranked.map(a=>a.name):[trPage('No appliances')];
      const applianceValues=ranked.length?ranked.map(a=>a.value):[0];
      if(window.insightChart)window.insightChart.destroy();
      window.insightChart=new Chart(document.getElementById('insightApplianceChart'),{
        type:'bar',data:{labels:applianceLabels,datasets:[{label:trPage('Daily energy')+' (kWh)',data:applianceValues,backgroundColor:ranked.map((_,i)=>['#34d399','#38bdf8','#fbbf24','#a78bfa','#fb7185','#2dd4bf'][i%6]).concat(ranked.length?[]:['#64748b']),borderRadius:7,borderSkipped:false,maxBarThickness:28}]},
        options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{backgroundColor:'#071827',titleColor:'#fff',bodyColor:'#dbeafe',padding:11,callbacks:{label:c=>` ${Number(c.parsed.x||0).toFixed(2)} kWh/day`}}},scales:{x:{beginAtZero:true,title:{display:true,text:trPage('Daily energy')+' (kWh)',color:'#f8fafc',font:{size:13,weight:'bold'}},grid:{color:'rgba(148,163,184,.22)'},ticks:{color:'#f8fafc',font:{size:12,weight:'700'},callback:v=>v+' kWh'}},y:{grid:{display:false},ticks:{color:'#f8fafc',font:{size:12,weight:'700'},autoSkip:false}}}}
      });
      const applianceText=document.getElementById('applianceInsightText');
      const applianceHighlight=document.getElementById('applianceInsightHighlight');
      if(ranked.length){const top=ranked[0];applianceText.textContent=`${top.name} is currently the largest estimated daily energy user. Compare the bar lengths to identify other appliances that may be worth reviewing.`;applianceHighlight.textContent=`Top estimated user: ${top.name} · ${top.value.toFixed(2)} kWh/day`;}else{applianceText.textContent='Add appliances and their normal usage hours to see a ranked breakdown of estimated daily electricity use.';applianceHighlight.textContent='No appliance data yet.';}

      if(window.trendChart)window.trendChart.destroy();
      const trendFactors=[0.96,1.04,0.99,1.06,1.01,1.08,1.03];
      const dayLabels=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(trPage);
      const trendValues=trendFactors.map(f=>+(dailyKwh*f).toFixed(2));
      window.trendChart=new Chart(document.getElementById('monthlyTrendChart'),{
        type:'bar',data:{labels:dayLabels,datasets:[{label:trPage('Estimated energy')+' (kWh)',data:trendValues,backgroundColor:['#38bdf8','#34d399','#60a5fa','#34d399','#38bdf8','#34d399','#60a5fa'],borderRadius:8,borderSkipped:false,maxBarThickness:42}]},
        options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{backgroundColor:'#071827',titleColor:'#fff',bodyColor:'#dbeafe',padding:11,callbacks:{label:c=>` ${c.parsed.y.toFixed(2)} kWh`}}},scales:{x:{grid:{display:false},ticks:{color:'#f8fafc',font:{size:13,weight:'800'},padding:8}},y:{beginAtZero:true,grid:{color:'rgba(148,163,184,.22)'},title:{display:true,text:'Energy (kWh)',color:'#f8fafc',font:{size:13,weight:'bold'}},ticks:{color:'#f1f5f9',font:{size:12,weight:'700'},callback:v=>v+' kWh',padding:8}}}}
      });
      const avg=trendValues.reduce((a,b)=>a+b,0)/trendValues.length;
      document.getElementById('weeklyInsightHighlight').textContent=`Average illustrative daily use: ${avg.toFixed(2)} kWh · Highest day: ${dayLabels[trendValues.indexOf(Math.max(...trendValues))]}.`;
      const kw=Math.max(.5,Math.ceil(monthlyKwh/120));document.getElementById('solarKw').textContent=kw.toFixed(1)+' kW estimated';document.getElementById('solarSavings').textContent='₹'+Math.round(bill*.45).toLocaleString()+' / month';
      const suggestions=[['Cooling','Set AC to 24°C–26°C, clean filters monthly and use sleep mode.'],['Lighting','Switch to LEDs and turn lights off in empty rooms.'],['Standby loads','Switch off TV, set-top box and chargers when not needed.'],['Appliance scheduling','Run full laundry loads and avoid repeated short cycles.'],['Refrigeration','Keep fridge seals clean and avoid frequent door opening.'],['High-load appliances','Use geyser only for the required duration; switch it off after use.']];document.getElementById('savingSuggestions').innerHTML=suggestions.map(([h,t])=>`<div class="rounded-xl bg-slate-900 border border-slate-700 p-3"><b class="text-emerald-300">${h}</b><p class="text-xs text-slate-300 mt-1">${t}</p></div>`).join('');
    }

    window.addEventListener('DOMContentLoaded', initApp); setInterval(updateGreeting,60000);
  


    const pageGroups={home:[0,6],appliances:[1],forecasting:[2],analytics:[3],challenges:[4],billing:[5],houses:[7]};
    function showPage(page){
      if(!pageGroups[page])return;
      if(['analytics','challenges','billing'].includes(page)&&appState.houses.length===0){showToast('Save your house to unlock this feature.');openRegisterModal('save');return;}
      const main=document.getElementById('workspace');Array.from(main.children).forEach((section,index)=>section.classList.toggle('hidden',!pageGroups[page].includes(index)));
      document.getElementById('heroSection').classList.toggle('hidden',page!=='home');
      document.getElementById('guestBanner').classList.toggle('hidden',appState.houses.length>0);
      document.querySelectorAll('.page-tab').forEach(tab=>tab.classList.toggle('active-tab',tab.dataset.page===page));
      if(['forecasting','analytics','billing'].includes(page))setTimeout(()=>[timeChart,shareChart,window.insightChart,window.trendChart].forEach(c=>{if(c)c.resize();}),120);
      if(page==='forecasting') loadForecastHistory();
      if(page==='billing') loadActualBillHistory();
      if(page==='houses') loadHousesPage();
      window.scrollTo({top:0,behavior:'smooth'});
    }
    function refreshFeatureLocks(){document.querySelectorAll('.gated-tab').forEach(t=>t.classList.toggle('unlocked',appState.houses.length>0));}
    const translations={
      en:{navHome:'Home',navAppliances:'Appliances',navForecast:'Forecasting',navBilling:'Billing Prediction',navInsights:'Energy Insights',navChallenges:'Challenges',heroTitle:'Predict Your Electricity Bill Before It Arrives.',insightTitle:'Energy Insights & Savings',forecastTitle:'Time-Based Consumption & Appliance Breakdown',addAppliance:'Add Household Appliance',billTitle:'Current Bill Prediction'},
      te:{navHome:'హోమ్',navAppliances:'గృహోపకరణాలు',navForecast:'వినియోగ అంచనా',navBilling:'బిల్లు అంచనా',navInsights:'శక్తి విశ్లేషణలు',navChallenges:'సవాళ్లు',heroTitle:'మీ విద్యుత్ బిల్లు రాకముందే అంచనా వేయండి.',insightTitle:'శక్తి విశ్లేషణలు & పొదుపు',forecastTitle:'సమయానుసార విద్యుత్ వినియోగం & ఉపకరణాల వివరాలు',addAppliance:'గృహోపకరణాన్ని జోడించండి',billTitle:'ప్రస్తుత విద్యుత్ బిల్లు అంచనా'},
      hi:{navHome:'होम',navAppliances:'घरेलू उपकरण',navForecast:'ऊर्जा पूर्वानुमान',navBilling:'बिल अनुमान',navInsights:'ऊर्जा जानकारी',navChallenges:'चुनौतियाँ',heroTitle:'बिजली का बिल आने से पहले उसका अनुमान लगाएँ।',insightTitle:'ऊर्जा जानकारी और बचत',forecastTitle:'समय के अनुसार बिजली खपत और उपकरण विवरण',addAppliance:'घरेलू उपकरण जोड़ें',billTitle:'वर्तमान बिजली बिल का अनुमान'}
    };
    const fullPageWords={
      te:{
        'Guest Mode Active:':'అతిథి మోడ్ సక్రియం:', 'Add appliances and inspect live bill forecasts freely. Save your home to keep its appliance list and switch between multiple properties in this browser.':'ఉపకరణాలను జోడించి బిల్లు అంచనాలను ఉచితంగా చూడండి. ఉపకరణాల జాబితాను భద్రపరచడానికి మీ ఇంటిని సేవ్ చేయండి.',
        'Predict Your Electricity Bill Before It Arrives.':'మీ విద్యుత్ బిల్లు రాకముందే అంచనా వేయండి.',
        'Vidyut Sanket helps households understand electricity use before the bill arrives. Select everyday appliances, enter quantity and daily usage hours, then explore estimated daily units, a 30-day bill projection and peak-demand periods—all in one simple dashboard.':'బిల్లు రాకముందే విద్యుత్ వినియోగాన్ని అర్థం చేసుకోవడానికి Vidyut Sanket సహాయపడుతుంది. ఉపకరణాలను ఎంచుకుని, పరిమాణం మరియు రోజువారీ వినియోగ గంటలను నమోదు చేసి, రోజువారీ యూనిట్లు, 30 రోజుల బిల్లు అంచనా మరియు అత్యధిక డిమాండ్ సమయాలను చూడండి.',
        'Daily Consumption':'రోజువారీ వినియోగం','Predicted Monthly Units':'అంచనా నెలవారీ యూనిట్లు','Estimated Monthly Bill':'అంచనా నెలవారీ బిల్లు','Peak Load Window':'అత్యధిక వినియోగ సమయం',
        'Time-Based Consumption & Appliance Breakdown':'సమయానుసార వినియోగం మరియు ఉపకరణాల వివరాలు','Time of day':'రోజులో సమయం','Time period':'సమయ విభాగం','Day':'రోజు','Month segment':'నెల భాగం','Energy consumption (kWh)':'విద్యుత్ వినియోగం (kWh)','Energy (kWh/day)':'విద్యుత్ (kWh/రోజు)','Estimated energy':'అంచనా విద్యుత్ వినియోగం','Daily consumption':'రోజువారీ వినియోగం',
        'Morning':'ఉదయం','Afternoon':'మధ్యాహ్నం','Evening':'సాయంత్రం','Night':'రాత్రి','Mon':'సోమ','Tue':'మంగళ','Wed':'బుధ','Thu':'గురు','Fri':'శుక్ర','Sat':'శని','Sun':'ఆది',
        'Current Bill Prediction':'ప్రస్తుత బిల్లు అంచనా','Predicted current bill':'ప్రస్తుత అంచనా బిల్లు','Projected units':'అంచనా యూనిట్లు','Active appliances':'క్రియాశీల ఉపకరణాలు','How to read this estimate':'ఈ అంచనాను ఎలా అర్థం చేసుకోవాలి',
        'About Vidyut Sanket':'Vidyut Sanket గురించి',"Understand your home's energy before the bill arrives.":'బిల్లు రాకముందే మీ ఇంటి విద్యుత్ వినియోగాన్ని అర్థం చేసుకోండి.',
        'Supported appliance types':'మద్దతు ఉన్న ఉపకరణాల రకాలు','Usage planning':'వినియోగ ప్రణాళిక','Monthly projection':'నెలవారీ అంచనా','Morning to night load':'ఉదయం నుంచి రాత్రి వరకు వినియోగం',
        'Save House':'ఇంటిని సేవ్ చేయండి','Add Appliance & Predict Energy':'ఉపకరణాన్ని జోడించి వినియోగాన్ని అంచనా వేయండి','Property Type':'ఆస్తి రకం','City / Tariff Zone':'నగరం / టారిఫ్ ప్రాంతం','Confirm & Persist House Data':'నిర్ధారించి ఇంటి వివరాలను సేవ్ చేయండి',
        'Instant Access • No Sign-Up Required to Start':'తక్షణ ప్రవేశం • ప్రారంభించడానికి నమోదు అవసరం లేదు','Start Adding Appliances':'ఉపకరణాలను జోడించడం ప్రారంభించండి','Spin-to-Save Wheel':'పొదుపు చక్రం','Live Engine Preview':'లైవ్ అంచనా ప్రివ్యూ','Guest Try-Now Mode':'అతిథి ప్రయత్న మోడ్','Projected Monthly':'అంచనా నెలవారీ వినియోగం','How is bill amount given?':'బిల్లు మొత్తం ఎలా లెక్కించారు?','Close ✕':'మూసివేయండి ✕','Pick an appliance—standard power rating is filled automatically.':'ఉపకరణాన్ని ఎంచుకోండి — ప్రామాణిక విద్యుత్ రేటింగ్ ఆటోమేటిక్‌గా నింపబడుతుంది.','Select Appliance Preset':'ఉపకరణాన్ని ఎంచుకోండి','Loading supported appliances…':'మద్దతు ఉన్న ఉపకరణాలు లోడ్ అవుతున్నాయి…','Quantity':'పరిమాణం','Hours per day':'రోజుకు గంటలు','Primary Usage Schedule':'ప్రధాన వినియోగ సమయం','Season Mode':'సీజన్ మోడ్','Normal / Mild (1.0x)':'సాధారణ / మితమైన (1.0x)','Peak Summer (+22% Cooling)':'వేసవి (+22% కూలింగ్)','Winter (+12% Heating)':'శీతాకాలం (+12% హీటింగ్)','Monsoon (+5% Humidity)':'వర్షాకాలం (+5% తేమ)','Active House Appliances':'ఇంటి క్రియాశీల ఉపకరణాలు','Appliance':'ఉపకరణం','Schedule':'షెడ్యూల్','Daily kWh':'రోజువారీ kWh','Action':'చర్య','Smart Load Alerts & Time-Shift Suggestions':'స్మార్ట్ లోడ్ హెచ్చరికలు మరియు సమయ మార్పు సూచనలు','Add appliances to detect peak vs. off-peak hours and receive load-shifting advice.':'అత్యధిక మరియు తక్కువ వినియోగ సమయాలను గుర్తించడానికి ఉపకరణాలను జోడించండి.','Analyze Morning, Afternoon, Evening, and Night load curves across Hourly, Daily, Weekly, and Monthly views.':'గంటల, రోజువారీ, వారపు మరియు నెలవారీ వీక్షణల్లో ఉదయం, మధ్యాహ్నం, సాయంత్రం మరియు రాత్రి వినియోగాన్ని విశ్లేషించండి.','Hourly (8–9 AM+)':'గంటల వారీ','Day Slots':'రోజు సమయాలు','Weekly':'వారపు','Monthly':'నెలవారీ','Energy use across the day':'రోజంతా విద్యుత్ వినియోగం','Estimated consumption for each selected time period':'ఎంచుకున్న ప్రతి సమయానికి అంచనా వినియోగం','Appliance-wise consumption':'ఉపకరణాల వారీ వినియోగం','Daily energy used by each appliance, ranked highest to lowest':'ప్రతి ఉపకరణం రోజువారీ వినియోగం — ఎక్కువ నుంచి తక్కువ వరకు','Yesterday vs. Today vs. Tomorrow Forecast Comparison':'నిన్న, ఈ రోజు మరియు రేపటి అంచనా పోలిక','Register to Save Historical Logs':'గత వినియోగ వివరాలను సేవ్ చేయడానికి నమోదు చేయండి','Time Window':'సమయ విభాగం','Yesterday (Baseline)':'నిన్న (ఆధారం)','Today (Current)':'ఈ రోజు (ప్రస్తుత)','Tomorrow (Projected)':'రేపు (అంచనా)','Status':'స్థితి','Understand what drives your bill and take practical steps to reduce it.':'మీ బిల్లును ప్రభావితం చేసే అంశాలను అర్థం చేసుకుని తగ్గించే చర్యలు తీసుకోండి.','APPLIANCE BREAKDOWN':'ఉపకరణాల వివరాలు','7-DAY ENERGY TREND':'7 రోజుల విద్యుత్ ధోరణి','ROOFTOP SOLAR POTENTIAL':'పైకప్పు సౌర విద్యుత్ అవకాశం','Actionable ways to save':'పొదుపు మార్గాలు','Interactive Gamified Savings':'ఆటల రూపంలో విద్యుత్ పొదుపు','Spin-to-Save Wheel & 30-Day Power Challenge':'పొదుపు చక్రం మరియు 30 రోజుల విద్యుత్ సవాలు','Challenge Streak':'సవాలు వరుస','Active Savings Mission':'ప్రస్తుత పొదుపు లక్ష్యం','30-Day Power Saver Challenge':'30 రోజుల విద్యుత్ పొదుపు సవాలు','Take today’s energy quiz':'ఈ రోజు విద్యుత్ క్విజ్ పూర్తి చేయండి','Level progression':'స్థాయి పురోగతి','Create a local demo account and save this home. For secure multi-device sync, connect a backend before production use.':'స్థానిక డెమో ఖాతాను సృష్టించి ఇంటిని సేవ్ చేయండి. పలు పరికరాల్లో సమకాలీకరణకు బ్యాకెండ్ అవసరం.','Generated User ID':'సృష్టించిన వినియోగదారు ID','User Name':'వినియోగదారు పేరు','House / Property Label':'ఇల్లు / ఆస్తి పేరు','Generated House ID':'సృష్టించిన ఇంటి ID','Independent House':'స్వతంత్ర ఇల్లు','Apartment / Flat':'అపార్ట్‌మెంట్ / ఫ్లాట్','Villa':'విల్లా','Small Office':'చిన్న కార్యాలయం','Create Password':'పాస్‌వర్డ్ సృష్టించండి','Live Usage Snapshot':'ప్రస్తుత వినియోగ సారాంశం','Watts Used Till Now':'ఇప్పటివరకు వినియోగించిన వాట్స్','Units Consumed Today':'ఈ రోజు వినియోగించిన యూనిట్లు','Highest Power-Consuming Appliance':'అత్యధిక విద్యుత్ వినియోగించే ఉపకరణం','Estimated monthly units':'అంచనా నెలవారీ యూనిట్లు','Projected monthly bill':'అంచనా నెలవారీ బిల్లు','Close Snapshot':'సారాంశాన్ని మూసివేయండి','Submit answer':'సమాధానాన్ని సమర్పించండి','No appliances':'ఇంకా ఉపకరణాలు లేవు','No appliances added yet. Add an appliance on the left to start predicting your bill.':'ఇంకా ఉపకరణాలు జోడించలేదు. బిల్లు అంచనా ప్రారంభించడానికి ఎడమవైపు ఉపకరణాన్ని జోడించండి.','Save your house to unlock this feature.':'ఈ ఫీచర్‌ను అన్‌లాక్ చేయడానికి మీ ఇంటిని సేవ్ చేయండి.','House saved successfully':'ఇల్లు విజయవంతంగా సేవ్ చేయబడింది','Choose an answer first.':'ముందుగా సమాధానాన్ని ఎంచుకోండి.','Correct! +50 Eco-XP — ':'సరైన సమాధానం! +50 Eco-XP — '
      },
      hi:{
        'Guest Mode Active:':'अतिथि मोड सक्रिय:', 'Add appliances and inspect live bill forecasts freely. Save your home to keep its appliance list and switch between multiple properties in this browser.':'उपकरण जोड़ें और बिजली बिल का अनुमान देखें। उपकरणों की सूची सुरक्षित रखने के लिए अपना घर सेव करें।',
        'Predict Your Electricity Bill Before It Arrives.':'बिजली का बिल आने से पहले उसका अनुमान लगाएँ।',
        'Vidyut Sanket helps households understand electricity use before the bill arrives. Select everyday appliances, enter quantity and daily usage hours, then explore estimated daily units, a 30-day bill projection and peak-demand periods—all in one simple dashboard.':'Vidyut Sanket परिवारों को बिल आने से पहले बिजली की खपत समझने में मदद करता है। उपकरण चुनें, उनकी संख्या और रोज़ाना उपयोग के घंटे दर्ज करें और दैनिक यूनिट, 30-दिन का बिल अनुमान तथा अधिकतम खपत का समय देखें।',
        'Daily Consumption':'दैनिक खपत','Predicted Monthly Units':'अनुमानित मासिक यूनिट','Estimated Monthly Bill':'अनुमानित मासिक बिल','Peak Load Window':'सबसे अधिक खपत का समय',
        'Time-Based Consumption & Appliance Breakdown':'समय के अनुसार खपत और उपकरणों का विवरण','Time of day':'दिन का समय','Time period':'समय अवधि','Day':'दिन','Month segment':'महीने का भाग','Energy consumption (kWh)':'बिजली की खपत (kWh)','Energy (kWh/day)':'बिजली (kWh/दिन)','Estimated energy':'अनुमानित बिजली खपत','Daily consumption':'दैनिक खपत',
        'Morning':'सुबह','Afternoon':'दोपहर','Evening':'शाम','Night':'रात','Mon':'सोम','Tue':'मंगल','Wed':'बुध','Thu':'गुरु','Fri':'शुक्र','Sat':'शनि','Sun':'रवि',
        'Current Bill Prediction':'वर्तमान बिल का अनुमान','Predicted current bill':'अनुमानित वर्तमान बिल','Projected units':'अनुमानित यूनिट','Active appliances':'चालू उपकरण','How to read this estimate':'इस अनुमान को कैसे समझें',
        'About Vidyut Sanket':'Vidyut Sanket के बारे में',"Understand your home's energy before the bill arrives.":'बिल आने से पहले अपने घर की बिजली खपत समझें।',
        'Supported appliance types':'उपलब्ध उपकरणों के प्रकार','Usage planning':'उपयोग की योजना','Monthly projection':'मासिक अनुमान','Morning to night load':'सुबह से रात तक की खपत',
        'Save House':'घर सेव करें','Add Appliance & Predict Energy':'उपकरण जोड़ें और खपत का अनुमान लगाएँ','Property Type':'संपत्ति का प्रकार','City / Tariff Zone':'शहर / टैरिफ क्षेत्र','Confirm & Persist House Data':'पुष्टि करें और घर का डेटा सेव करें',
        'Instant Access • No Sign-Up Required to Start':'तुरंत उपयोग • शुरू करने के लिए पंजीकरण आवश्यक नहीं','Start Adding Appliances':'उपकरण जोड़ना शुरू करें','Spin-to-Save Wheel':'बचत स्पिन व्हील','Live Engine Preview':'लाइव अनुमान पूर्वावलोकन','Guest Try-Now Mode':'अतिथि परीक्षण मोड','Projected Monthly':'अनुमानित मासिक खपत','How is bill amount given?':'बिल की राशि कैसे निकाली गई?','Close ✕':'बंद करें ✕','Pick an appliance—standard power rating is filled automatically.':'उपकरण चुनें — मानक पावर रेटिंग अपने आप भरी जाएगी।','Select Appliance Preset':'उपकरण चुनें','Loading supported appliances…':'उपलब्ध उपकरण लोड हो रहे हैं…','Quantity':'मात्रा','Hours per day':'प्रतिदिन घंटे','Primary Usage Schedule':'मुख्य उपयोग समय','Season Mode':'मौसम मोड','Normal / Mild (1.0x)':'सामान्य / हल्का (1.0x)','Peak Summer (+22% Cooling)':'गर्मी (+22% कूलिंग)','Winter (+12% Heating)':'सर्दी (+12% हीटिंग)','Monsoon (+5% Humidity)':'मानसून (+5% नमी)','Active House Appliances':'घर के सक्रिय उपकरण','Appliance':'उपकरण','Schedule':'समय-सारणी','Daily kWh':'दैनिक kWh','Action':'कार्रवाई','Smart Load Alerts & Time-Shift Suggestions':'स्मार्ट लोड अलर्ट और समय बदलने के सुझाव','Add appliances to detect peak vs. off-peak hours and receive load-shifting advice.':'अधिक और कम खपत के समय पहचानने तथा उपयोग का समय बदलने के सुझाव पाने के लिए उपकरण जोड़ें।','Analyze Morning, Afternoon, Evening, and Night load curves across Hourly, Daily, Weekly, and Monthly views.':'घंटेवार, दैनिक, साप्ताहिक और मासिक दृश्यों में सुबह, दोपहर, शाम और रात की खपत का विश्लेषण करें।','Hourly (8–9 AM+)':'घंटेवार','Day Slots':'दिन के समय','Weekly':'साप्ताहिक','Monthly':'मासिक','Energy use across the day':'दिनभर बिजली की खपत','Estimated consumption for each selected time period':'चुनी गई प्रत्येक समय अवधि की अनुमानित खपत','Appliance-wise consumption':'उपकरण के अनुसार खपत','Daily energy used by each appliance, ranked highest to lowest':'प्रत्येक उपकरण की दैनिक खपत — अधिक से कम क्रम में','Yesterday vs. Today vs. Tomorrow Forecast Comparison':'कल, आज और आने वाले कल के अनुमान की तुलना','Register to Save Historical Logs':'पुराने रिकॉर्ड सेव करने के लिए पंजीकरण करें','Time Window':'समय अवधि','Yesterday (Baseline)':'कल (आधार)','Today (Current)':'आज (वर्तमान)','Tomorrow (Projected)':'आने वाला कल (अनुमान)','Status':'स्थिति','Understand what drives your bill and take practical steps to reduce it.':'अपने बिल के कारण समझें और उसे कम करने के व्यावहारिक कदम उठाएँ।','APPLIANCE BREAKDOWN':'उपकरणों का विवरण','7-DAY ENERGY TREND':'7-दिन की बिजली प्रवृत्ति','ROOFTOP SOLAR POTENTIAL':'छत पर सौर ऊर्जा की संभावना','Actionable ways to save':'बचत के उपयोगी तरीके','Interactive Gamified Savings':'खेल के माध्यम से बिजली बचत','Spin-to-Save Wheel & 30-Day Power Challenge':'बचत स्पिन व्हील और 30-दिन की बिजली चुनौती','Challenge Streak':'चुनौती की निरंतरता','Active Savings Mission':'सक्रिय बचत लक्ष्य','30-Day Power Saver Challenge':'30-दिन की बिजली बचत चुनौती','Take today’s energy quiz':'आज की ऊर्जा क्विज़ लें','Level progression':'स्तर की प्रगति','Create a local demo account and save this home. For secure multi-device sync, connect a backend before production use.':'स्थानीय डेमो खाता बनाकर घर सेव करें। कई उपकरणों में सुरक्षित सिंक के लिए बैकएंड आवश्यक है।','Generated User ID':'बनाई गई यूज़र ID','User Name':'उपयोगकर्ता का नाम','House / Property Label':'घर / संपत्ति का नाम','Generated House ID':'बनाई गई घर ID','Independent House':'स्वतंत्र मकान','Apartment / Flat':'अपार्टमेंट / फ्लैट','Villa':'विला','Small Office':'छोटा कार्यालय','Create Password':'पासवर्ड बनाएँ','Live Usage Snapshot':'लाइव उपयोग सारांश','Watts Used Till Now':'अब तक उपयोग किए गए वाट','Units Consumed Today':'आज उपयोग की गई यूनिट','Highest Power-Consuming Appliance':'सबसे अधिक बिजली उपयोग करने वाला उपकरण','Estimated monthly units':'अनुमानित मासिक यूनिट','Projected monthly bill':'अनुमानित मासिक बिल','Close Snapshot':'सारांश बंद करें','Submit answer':'उत्तर जमा करें','No appliances':'अभी कोई उपकरण नहीं','No appliances added yet. Add an appliance on the left to start predicting your bill.':'अभी उपकरण नहीं जोड़े गए। बिल का अनुमान शुरू करने के लिए बाईं ओर उपकरण जोड़ें।','Save your house to unlock this feature.':'इस सुविधा को अनलॉक करने के लिए अपना घर सेव करें।','House saved successfully':'घर सफलतापूर्वक सेव हुआ','Choose an answer first.':'पहले एक उत्तर चुनें।','Correct! +50 Eco-XP — ':'सही! +50 Eco-XP — '
      }
    };
    const originalTextNodes=new Map(), originalPlaceholders=new Map(), originalOptionLabels=new Map();
    function trPage(text){const lang=localStorage.getItem('volt_language')||'en';return (fullPageWords[lang]&&fullPageWords[lang][text])||text;}
    function translateStaticText(lang){
      const dict=fullPageWords[lang]||{};
      const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
      const nodes=[]; while(walker.nextNode()) nodes.push(walker.currentNode);
      nodes.forEach(node=>{if(!originalTextNodes.has(node))originalTextNodes.set(node,node.nodeValue);const raw=originalTextNodes.get(node),trim=raw.trim();node.nodeValue=(lang!=='en'&&dict[trim])?raw.replace(trim,dict[trim]):raw;});
      document.querySelectorAll('input[placeholder],textarea[placeholder]').forEach(el=>{if(!originalPlaceholders.has(el))originalPlaceholders.set(el,el.placeholder);const original=originalPlaceholders.get(el);el.placeholder=(lang!=='en'&&dict[original])?dict[original]:original;});
      document.querySelectorAll('select option').forEach(el=>{if(!originalOptionLabels.has(el))originalOptionLabels.set(el,el.textContent);const original=originalOptionLabels.get(el);el.textContent=(lang!=='en'&&dict[original.trim()])?dict[original.trim()]:original;});
    }
    function setLanguage(lang){
      localStorage.setItem('volt_language',lang);document.documentElement.lang=lang;
      // Restore English source labels before applying the selected language so switching is reversible.
      
      document.querySelectorAll('[data-i18n]').forEach(el=>{const key=el.dataset.i18n;el.textContent=translations[lang]?.[key]||translations.en[key]||el.textContent;});
      translateStaticText(lang);updateGreetingLanguage(lang);updateGreeting();
      if(typeof recalculateAll==='function')recalculateAll();
    }
    function updateGreetingLanguage(lang){const el=document.getElementById('dynamicGreeting');if(!el)return;const h=new Date().getHours(),key=h<12?'morning':h<17?'afternoon':'evening';const words={en:{morning:'Good Morning',afternoon:'Good Afternoon',evening:'Good Evening'},te:{morning:'శుభోదయం',afternoon:'శుభ మధ్యాహ్నం',evening:'శుభ సాయంత్రం'},hi:{morning:'सुप्रभात',afternoon:'नमस्कार',evening:'शुभ संध्या'}};el.textContent=words[lang]?.[key]||words.en[key];}
    window.addEventListener('DOMContentLoaded',()=>{const lang=localStorage.getItem('volt_language')||'en';document.getElementById('languageSelect').value=lang;setLanguage(lang);updateGreeting();updateGreetingLanguage(lang);refreshFeatureLocks();showPage('home');requestAnimationFrame(()=>window.scrollTo(0,0));});
  