#if WINDOWS
using System.Runtime.InteropServices;
using System.Text.Json;
using Interop.UIAutomationClient;

namespace OverjoyedVersion3;

/// <summary>
/// Uses native Microsoft UI Automation (UIA3) to find the enabled, keyboard-focusable controls inside the
/// eye-tracking WebView2 document and to move keyboard focus to one of them. All UIA calls run
/// off the UI thread, because a UIA client querying its own UI from the UI thread can deadlock.
/// </summary>
internal sealed class UiaWebViewNavigator
{
    private static readonly TimeSpan ScanInterval = TimeSpan.FromMilliseconds(750);

    private readonly IntPtr _hwnd;
    private readonly string _host;
    private readonly string _title;
    private readonly Action<string> _postControls;
    private readonly Action<string> _postStatus;
    private readonly object _gate = new();
    private Dictionary<string, IUIAutomationElement> _elements = [];
    private CancellationTokenSource? _scan;
    private bool _paused;
    private long _mapVersion;

    public UiaWebViewNavigator(IntPtr hwnd, string host, string title, Action<string> postControls,
        Action<string> postStatus)
    {
        _hwnd = hwnd;
        _host = host;
        _title = title;
        _postControls = postControls;
        _postStatus = postStatus;
    }

    public bool IsRunning => _scan != null;

    public void Start()
    {
        CancellationToken token;
        lock (_gate)
        {
            _paused = false;
            _mapVersion++;
            if (_scan != null) return;
            _scan = new CancellationTokenSource();
            token = _scan.Token;
        }
        _ = Task.Run(() => ScanLoopAsync(token), token);
    }

    public void Pause()
    {
        lock (_gate)
        {
            _paused = true;
            _mapVersion++;
        }
    }

    public void Stop()
    {
        lock (_gate)
        {
            _scan?.Cancel();
            _scan?.Dispose();
            _scan = null;
            _mapVersion++;
            _elements = [];
        }
    }

    public void Focus(string id)
    {
        IUIAutomationElement? element;
        lock (_gate) _elements.TryGetValue(id, out element);
        if (element == null)
        {
            _postStatus("Selected control is no longer available. Waiting for a refreshed map.");
            return;
        }
        _ = Task.Run(() =>
        {
            try
            {
                element.SetFocus();
            }
            catch (Exception error) when (IsUiaFailure(error))
            {
                System.Diagnostics.Trace.TraceWarning($"UIA focus failed: {error.Message}");
                _postStatus($"Unable to focus the selected control: {error.Message}");
            }
        });
    }

    private async Task ScanLoopAsync(CancellationToken token)
    {
        IUIAutomation? automation = null;
        IUIAutomationCondition? focusableCondition = null;
        IUIAutomationElement? document = null;
        var lastPayload = "";
        var lastStatus = "";
        var lastVersion = -1L;
        while (!token.IsCancellationRequested)
        {
            bool paused;
            long version;
            lock (_gate)
            {
                paused = _paused;
                version = _mapVersion;
            }
            try
            {
                if (!paused)
                {
                    // The managed UIA2 client cannot see this WinUI WebView's Chromium fragment.
                    automation ??= new CUIAutomation8();
                    focusableCondition ??= automation.CreateAndConditionFromArray([
                        automation.CreatePropertyCondition(UIA_PropertyIds.UIA_IsKeyboardFocusablePropertyId, true),
                        automation.CreatePropertyCondition(UIA_PropertyIds.UIA_IsEnabledPropertyId, true),
                        automation.CreatePropertyCondition(UIA_PropertyIds.UIA_IsOffscreenPropertyId, false)]);
                    document ??= FindDocument(automation);
                    if (document != null)
                    {
                        var payload = Scan(document, focusableCondition, token, version);
                        if (payload == null) document = null;
                        else if ((payload != lastPayload || version != lastVersion) && !token.IsCancellationRequested)
                        {
                            lastPayload = payload;
                            lastVersion = version;
                            lastStatus = "";
                            _postControls(payload);
                        }
                    }
                    else if (lastStatus != "WebView accessibility document not found. Retrying...")
                    {
                        lastStatus = "WebView accessibility document not found. Retrying...";
                        _postStatus(lastStatus);
                    }
                }
            }
            catch (Exception error) when (IsUiaFailure(error))
            {
                document = null;
                var message = $"UI Automation scan failed: {error.Message}";
                if (message != lastStatus && !token.IsCancellationRequested)
                {
                    lastStatus = message;
                    System.Diagnostics.Trace.TraceWarning(message);
                    _postStatus(message);
                }
            }

            try
            {
                await Task.Delay(ScanInterval, token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    private IUIAutomationElement? FindDocument(IUIAutomation automation)
    {
        var root = automation.ElementFromHandle(_hwnd);
        var documents = root.FindAll(TreeScope.TreeScope_Descendants,
            automation.CreatePropertyCondition(UIA_PropertyIds.UIA_ControlTypePropertyId,
                UIA_ControlTypeIds.UIA_DocumentControlTypeId));
        IUIAutomationElement? byTitle = null;
        for (var index = 0; index < documents.Length; index++)
        {
            var candidate = documents.GetElement(index);
            if (candidate.GetCurrentPattern(UIA_PatternIds.UIA_ValuePatternId) is IUIAutomationValuePattern value &&
                Uri.TryCreate(value.CurrentValue, UriKind.Absolute, out var url) &&
                url.Scheme == Uri.UriSchemeHttps && url.Host == _host)
                return candidate;
            if (byTitle == null && candidate.CurrentFrameworkId == "Chrome" && candidate.CurrentName == _title)
                byTitle = candidate;
        }
        return byTitle;
    }

    /// <summary>Returns the controls as JSON fractions of the document rect, or null when the document is gone.</summary>
    private string? Scan(IUIAutomationElement document, IUIAutomationCondition focusableCondition,
        CancellationToken token, long version)
    {
        var bounds = document.CurrentBoundingRectangle;
        var width = bounds.right - bounds.left;
        var height = bounds.bottom - bounds.top;
        if (width <= 0 || height <= 0) return null;

        var found = document.FindAll(TreeScope.TreeScope_Descendants, focusableCondition);
        var elements = new Dictionary<string, IUIAutomationElement>();
        var controls = new List<ControlRect>();
        for (var index = 0; index < found.Length; index++)
        {
            try
            {
                var element = found.GetElement(index);
                var rect = element.CurrentBoundingRectangle;
                if (rect.right <= rect.left || rect.bottom <= rect.top) continue;
                var left = Math.Max(rect.left, bounds.left);
                var top = Math.Max(rect.top, bounds.top);
                var right = Math.Min(rect.right, bounds.right);
                var bottom = Math.Min(rect.bottom, bounds.bottom);
                if (right <= left || bottom <= top) continue;

                var id = string.Join('.', element.GetRuntimeId());
                if (!elements.TryAdd(id, element)) continue;
                controls.Add(new ControlRect(id,
                    Fraction(left - bounds.left, width), Fraction(top - bounds.top, height),
                    Fraction(right - left, width), Fraction(bottom - top, height)));
            }
            catch (COMException error) when (error.HResult == unchecked((int)0x80040201))
            {
                // The element disappeared between FindAll and reading it.
            }
        }

        lock (_gate)
        {
            if (_paused || token.IsCancellationRequested || version != _mapVersion) return null;
            _elements = elements;
        }
        return JsonSerializer.Serialize(controls);
    }

    private static double Fraction(double value, double total) => Math.Round(value / total, 5);

    private static bool IsUiaFailure(Exception error) =>
        error is InvalidOperationException or COMException or ArgumentException;

    private sealed record ControlRect(string id, double x, double y, double w, double h);
}
#endif
