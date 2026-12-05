// PhoneBridge virtual camera.
//
// A minimal DirectShow push-source filter. It has no input pin: a worker thread
// polls a local HTTP endpoint for the newest JPEG frame, decodes it with WIC,
// scales it to whatever size the consumer negotiated, and pushes it downstream
// through IMemInputPin::Receive.
//
// Why a filter and not something newer: Windows only lets *packaged* apps
// register a Media Foundation virtual camera, while DirectShow is what Chrome,
// Edge, Firefox, Zoom, Teams, WeChat and OBS actually enumerate. One in-proc
// COM DLL covers all of them on Windows 10 and 11.
//
// The frame source is deliberately dumb (HTTP + JPEG) so the process boundary
// stays trivial: Electron serves /frame.jpg, this filter reads it.

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <initguid.h>
#include <dshow.h>
#include <wincodec.h>
#include <shlwapi.h>
#include <winhttp.h>
#include <strsafe.h>

#include <atomic>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "uuid.lib")
#pragma comment(lib, "strmiids.lib")
#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "advapi32.lib")

// {7B1E9C2A-4D3F-4A6B-9E21-5C8D0F3A7B14}
DEFINE_GUID(CLSID_PhoneBridgeCamera,
            0x7b1e9c2a, 0x4d3f, 0x4a6b, 0x9e, 0x21, 0x5c, 0x8d, 0x0f, 0x3a, 0x7b, 0x14);

static const wchar_t* kFilterName = L"PhoneBridge Camera";
static const wchar_t* kPinName = L"Output";

// Must match packages/desktop/src/main/vcam.ts
static const wchar_t* kFrameHost = L"127.0.0.1";
static const INTERNET_PORT kFramePort = 8789;
static const wchar_t* kFramePath = L"/frame.jpg";

static const int kFrameRate = 30;
static const REFERENCE_TIME kFrameDuration = 10000000 / kFrameRate;

static const SIZE kSizes[] = {
    {1920, 1080},
    {1280, 720},
    {640, 480},
};
static const int kSizeCount = (int)(sizeof(kSizes) / sizeof(kSizes[0]));

static HINSTANCE g_hInst = nullptr;

/* ------------------------------- media type -------------------------------- */

static AM_MEDIA_TYPE* MakeVideoType(const SIZE& size) {
    auto* mt = (AM_MEDIA_TYPE*)CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE));
    if (!mt) return nullptr;
    ZeroMemory(mt, sizeof(*mt));
    mt->majortype = MEDIATYPE_Video;
    mt->subtype = MEDIASUBTYPE_RGB32;
    mt->bFixedSizeSamples = TRUE;
    mt->bTemporalCompression = FALSE;
    mt->lSampleSize = size.cx * size.cy * 4;
    mt->formattype = FORMAT_VideoInfo;
    mt->pUnk = nullptr;
    mt->cbFormat = sizeof(VIDEOINFOHEADER);
    mt->pbFormat = (BYTE*)CoTaskMemAlloc(sizeof(VIDEOINFOHEADER));
    if (!mt->pbFormat) {
        CoTaskMemFree(mt);
        return nullptr;
    }
    auto* vih = (VIDEOINFOHEADER*)mt->pbFormat;
    ZeroMemory(vih, sizeof(*vih));
    vih->AvgTimePerFrame = kFrameDuration;
    vih->bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    vih->bmiHeader.biWidth = size.cx;
    // Negative height means top-down rows, which is what WIC hands us.
    vih->bmiHeader.biHeight = -size.cy;
    vih->bmiHeader.biPlanes = 1;
    vih->bmiHeader.biBitCount = 32;
    vih->bmiHeader.biCompression = BI_RGB;
    vih->bmiHeader.biSizeImage = size.cx * size.cy * 4;
    return mt;
}

static void FreeMediaType(AM_MEDIA_TYPE& mt) {
    if (mt.cbFormat && mt.pbFormat) {
        CoTaskMemFree(mt.pbFormat);
    }
    if (mt.pUnk) {
        mt.pUnk->Release();
    }
    mt.cbFormat = 0;
    mt.pbFormat = nullptr;
    mt.pUnk = nullptr;
}

static void DeleteMediaType(AM_MEDIA_TYPE* mt) {
    if (!mt) return;
    FreeMediaType(*mt);
    CoTaskMemFree(mt);
}

static AM_MEDIA_TYPE* CopyMediaType(const AM_MEDIA_TYPE* src) {
    if (!src) return nullptr;
    auto* dst = (AM_MEDIA_TYPE*)CoTaskMemAlloc(sizeof(AM_MEDIA_TYPE));
    if (!dst) return nullptr;
    *dst = *src;
    if (src->cbFormat && src->pbFormat) {
        dst->pbFormat = (BYTE*)CoTaskMemAlloc(src->cbFormat);
        if (!dst->pbFormat) {
            CoTaskMemFree(dst);
            return nullptr;
        }
        memcpy(dst->pbFormat, src->pbFormat, src->cbFormat);
    } else {
        dst->cbFormat = 0;
        dst->pbFormat = nullptr;
    }
    if (src->pUnk) src->pUnk->AddRef();
    return dst;
}

static HRESULT DupString(const wchar_t* src, LPWSTR* out) {
    const size_t len = wcslen(src) + 1;
    auto* buffer = (LPWSTR)CoTaskMemAlloc(len * sizeof(wchar_t));
    if (!buffer) return E_OUTOFMEMORY;
    memcpy(buffer, src, len * sizeof(wchar_t));
    *out = buffer;
    return S_OK;
}

static bool IsOurType(const AM_MEDIA_TYPE* mt) {
    if (!mt) return false;
    if (mt->majortype != MEDIATYPE_Video) return false;
    if (mt->subtype != MEDIASUBTYPE_RGB32 && mt->subtype != MEDIASUBTYPE_ARGB32 &&
        mt->subtype != MEDIASUBTYPE_RGB24 && mt->subtype != MEDIASUBTYPE_YUY2) {
        return false;
    }
    return mt->formattype == FORMAT_VideoInfo && mt->cbFormat >= sizeof(VIDEOINFOHEADER);
}

static SIZE SizeOfType(const AM_MEDIA_TYPE* mt) {
    if (!mt || !mt->pbFormat) return kSizes[0];
    auto* vih = (VIDEOINFOHEADER*)mt->pbFormat;
    SIZE s;
    s.cx = vih->bmiHeader.biWidth;
    s.cy = vih->bmiHeader.biHeight < 0 ? -vih->bmiHeader.biHeight : vih->bmiHeader.biHeight;
    if (s.cx <= 0 || s.cy <= 0) s = kSizes[0];
    // Keep it sane; a 4K request would just cost CPU with no visible gain.
    if (s.cx > 1920 || s.cy > 1080) {
        double scale = min(1920.0 / s.cx, 1080.0 / s.cy);
        s.cx = ((int)(s.cx * scale) + 1) & ~1;
        s.cy = ((int)(s.cy * scale) + 1) & ~1;
    }
    return s;
}

/* ------------------------------ frame pulling ------------------------------ */

/**
 * Fetches the newest JPEG from the local hub and decodes it into a caller
 * supplied RGB32 buffer. Keeps the WinHTTP session alive across frames because
 * reconnecting 30 times a second is surprisingly expensive.
 */
class FramePuller {
  public:
    ~FramePuller() { Close(); }

    void Close() {
        if (m_request) {
            WinHttpCloseHandle(m_request);
            m_request = nullptr;
        }
        if (m_connection) {
            WinHttpCloseHandle(m_connection);
            m_connection = nullptr;
        }
        if (m_session) {
            WinHttpCloseHandle(m_session);
            m_session = nullptr;
        }
    }

    bool Pull(std::vector<BYTE>& jpeg) {
        if (!EnsureSession()) return false;
        if (m_request) {
            WinHttpCloseHandle(m_request);
            m_request = nullptr;
        }
        m_request = WinHttpOpenRequest(m_connection, L"GET", kFramePath, nullptr,
                                       WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0);
        if (!m_request) {
            Close();
            return false;
        }
        if (!WinHttpSendRequest(m_request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, nullptr, 0, 0, 0) ||
            !WinHttpReceiveResponse(m_request, nullptr)) {
            Close();
            return false;
        }

        DWORD status = 0;
        DWORD statusSize = sizeof(status);
        WinHttpQueryHeaders(m_request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                            WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize, WINHTTP_NO_HEADER_INDEX);
        if (status != 200) return false;

        jpeg.clear();
        BYTE chunk[16384];
        for (;;) {
            DWORD read = 0;
            if (!WinHttpReadData(m_request, chunk, sizeof(chunk), &read) || read == 0) break;
            jpeg.insert(jpeg.end(), chunk, chunk + read);
            if (jpeg.size() > 16u * 1024u * 1024u) break;  // runaway guard
        }
        return !jpeg.empty();
    }

    /** Decodes `jpeg` and writes `dstW x dstH` RGB32 pixels into `out`. */
    bool Decode(const std::vector<BYTE>& jpeg, int dstW, int dstH, BYTE* out, int stride) {
        if (jpeg.empty() || !out) return false;
        if (!EnsureWic()) return false;

        IStream* stream = SHCreateMemStream(jpeg.data(), (UINT)jpeg.size());
        if (!stream) return false;

        IWICBitmapDecoder* decoder = nullptr;
        IWICBitmapFrameDecode* frame = nullptr;
        IWICFormatConverter* converter = nullptr;
        IWICBitmapScaler* scaler = nullptr;
        IWICBitmapSource* source = nullptr;
        bool ok = false;

        do {
            if (FAILED(m_wic->CreateDecoderFromStream(stream, nullptr, WICDecodeMetadataCacheOnDemand,
                                                      &decoder))) {
                break;
            }
            if (FAILED(decoder->GetFrame(0, &frame))) break;
            if (FAILED(m_wic->CreateFormatConverter(&converter))) break;
            if (FAILED(converter->Initialize(frame, GUID_WICPixelFormat32bppBGR,
                                             WICBitmapDitherTypeNone, nullptr, 0,
                                             WICBitmapPaletteTypeCustom))) {
                break;
            }

            UINT srcW = 0, srcH = 0;
            converter->GetSize(&srcW, &srcH);
            if ((int)srcW != dstW || (int)srcH != dstH) {
                if (FAILED(m_wic->CreateBitmapScaler(&scaler))) break;
                if (FAILED(scaler->Initialize(converter, dstW, dstH, WICBitmapInterpolationModeLinear))) {
                    break;
                }
                source = scaler;
            } else {
                source = converter;
            }

            ok = SUCCEEDED(source->CopyPixels(nullptr, stride, (UINT)(stride * dstH), out));
        } while (false);

        if (scaler) scaler->Release();
        if (converter) converter->Release();
        if (frame) frame->Release();
        if (decoder) decoder->Release();
        stream->Release();
        return ok;
    }

  private:
    bool EnsureSession() {
        if (m_request || m_connection) return m_connection != nullptr;
        if (!m_session) {
            // NO_PROXY matters: a system proxy would happily try to tunnel a
            // 127.0.0.1 request and time out.
            m_session = WinHttpOpen(L"PhoneBridge/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                    WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
            if (!m_session) return false;
        }
        m_connection = WinHttpConnect(m_session, kFrameHost, kFramePort, 0);
        return m_connection != nullptr;
    }

    bool EnsureWic() {
        if (m_wic) return true;
        return SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                          IID_PPV_ARGS(&m_wic)));
    }

    HINTERNET m_session = nullptr;
    HINTERNET m_connection = nullptr;
    HINTERNET m_request = nullptr;
    IWICImagingFactory* m_wic = nullptr;
};

/* ---------------------------- enum media types ----------------------------- */

class CEnumMediaTypes : public IEnumMediaTypes {
  public:
    CEnumMediaTypes(int index) : m_ref(1), m_index(index) {}

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumMediaTypes) {
            *ppv = static_cast<IEnumMediaTypes*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&m_ref); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG n = InterlockedDecrement(&m_ref);
        if (n == 0) delete this;
        return n;
    }

    STDMETHODIMP Next(ULONG count, AM_MEDIA_TYPE** types, ULONG* fetched) override {
        ULONG done = 0;
        while (done < count && m_index < kSizeCount) {
            types[done] = MakeVideoType(kSizes[m_index]);
            if (!types[done]) break;
            ++m_index;
            ++done;
        }
        if (fetched) *fetched = done;
        return done == count ? S_OK : S_FALSE;
    }
    STDMETHODIMP Skip(ULONG count) override {
        m_index += (int)count;
        return m_index < kSizeCount ? S_OK : S_FALSE;
    }
    STDMETHODIMP Reset() override {
        m_index = 0;
        return S_OK;
    }
    STDMETHODIMP Clone(IEnumMediaTypes** out) override {
        if (!out) return E_POINTER;
        *out = new CEnumMediaTypes(m_index);
        return *out ? S_OK : E_OUTOFMEMORY;
    }

  private:
    LONG m_ref;
    int m_index;
};

/* --------------------------------- the pin --------------------------------- */

class CVirtualCam;

class COutputPin : public IPin, public IAMStreamConfig {
  public:
    explicit COutputPin(CVirtualCam* owner) : m_ref(1), m_owner(owner), m_size(kSizes[0]) {}

    // IUnknown
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&m_ref); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG n = InterlockedDecrement(&m_ref);
        if (n == 0) delete this;
        return n;
    }

    // IPin
    STDMETHODIMP Connect(IPin* receivePin, const AM_MEDIA_TYPE* mt) override;
    STDMETHODIMP ReceiveConnection(IPin*, const AM_MEDIA_TYPE*) override { return E_UNEXPECTED; }
    STDMETHODIMP Disconnect() override;
    STDMETHODIMP ConnectedTo(IPin** pin) override;
    STDMETHODIMP ConnectionMediaType(AM_MEDIA_TYPE* mt) override;
    STDMETHODIMP QueryPinInfo(PIN_INFO* info) override;
    STDMETHODIMP QueryDirection(PIN_DIRECTION* dir) override {
        if (!dir) return E_POINTER;
        *dir = PINDIR_OUTPUT;
        return S_OK;
    }
    STDMETHODIMP QueryId(LPWSTR* id) override {
        if (!id) return E_POINTER;
        return DupString(kPinName, id);
    }
    STDMETHODIMP QueryAccept(const AM_MEDIA_TYPE* mt) override;
    STDMETHODIMP EnumMediaTypes(IEnumMediaTypes** out) override;
    STDMETHODIMP QueryInternalConnections(IPin** pins, ULONG* count) override { return E_NOTIMPL; }
    STDMETHODIMP EndOfStream() override { return S_OK; }
    STDMETHODIMP BeginFlush() override { return S_OK; }
    STDMETHODIMP EndFlush() override { return S_OK; }
    STDMETHODIMP NewSegment(REFERENCE_TIME, REFERENCE_TIME, double) override { return S_OK; }

    // IAMStreamConfig
    STDMETHODIMP SetFormat(AM_MEDIA_TYPE* mt) override;
    STDMETHODIMP GetFormat(AM_MEDIA_TYPE** mt) override;
    STDMETHODIMP GetNumberOfCapabilities(int* count, int* size) override {
        if (!count || !size) return E_POINTER;
        *count = kSizeCount;
        *size = sizeof(VIDEO_STREAM_CONFIG_CAPS);
        return S_OK;
    }
    STDMETHODIMP GetStreamCaps(int index, AM_MEDIA_TYPE** mt, BYTE* caps) override;

    SIZE CurrentSize() const { return m_size; }
    IMemInputPin* Downstream() const { return m_input; }
    bool Connected() const { return m_input != nullptr; }

  private:
    LONG m_ref;
    CVirtualCam* m_owner;
    SIZE m_size;
    IPin* m_downstream = nullptr;
    IMemInputPin* m_input = nullptr;
    AM_MEDIA_TYPE m_type{};
    bool m_hasType = false;
};

/* -------------------------------- enum pins -------------------------------- */

class CEnumPins : public IEnumPins {
  public:
    explicit CEnumPins(COutputPin* pin) : m_ref(1), m_pin(pin) {
        if (m_pin) m_pin->AddRef();
    }

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IEnumPins) {
            *ppv = static_cast<IEnumPins*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&m_ref); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG n = InterlockedDecrement(&m_ref);
        if (n == 0) delete this;
        return n;
    }

    STDMETHODIMP Next(ULONG count, IPin** pins, ULONG* fetched) override {
        ULONG done = 0;
        if (m_index == 0 && count > 0 && m_pin) {
            pins[0] = m_pin;
            m_pin->AddRef();
            m_index = 1;
            done = 1;
        }
        if (fetched) *fetched = done;
        return done == count ? S_OK : S_FALSE;
    }
    STDMETHODIMP Skip(ULONG count) override {
        if (m_index + (int)count > 1) {
            m_index = 1;
            return S_FALSE;
        }
        m_index += (int)count;
        return S_OK;
    }
    STDMETHODIMP Reset() override {
        m_index = 0;
        return S_OK;
    }
    STDMETHODIMP Clone(IEnumPins** out) override {
        if (!out) return E_POINTER;
        auto* clone = new CEnumPins(m_pin);
        clone->m_index = m_index;
        *out = clone;
        return S_OK;
    }

  private:
    LONG m_ref;
    COutputPin* m_pin;
    int m_index = 0;
};

/* ------------------------------- the filter -------------------------------- */

class CVirtualCam : public IBaseFilter {
  public:
    CVirtualCam() : m_ref(1) { m_pin = new COutputPin(this); }
    ~CVirtualCam() {
        StopDelivery();
        if (m_pin) m_pin->Release();
    }

    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IPersist || riid == IID_IMediaFilter ||
            riid == IID_IBaseFilter) {
            *ppv = static_cast<IBaseFilter*>(this);
            AddRef();
            return S_OK;
        }
        if (riid == IID_IAMStreamConfig) {
            *ppv = static_cast<IAMStreamConfig*>(m_pin);
            m_pin->AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&m_ref); }
    STDMETHODIMP_(ULONG) Release() override {
        ULONG n = InterlockedDecrement(&m_ref);
        if (n == 0) delete this;
        return n;
    }

    // IPersist
    STDMETHODIMP GetClassID(CLSID* clsid) override {
        if (!clsid) return E_POINTER;
        *clsid = CLSID_PhoneBridgeCamera;
        return S_OK;
    }

    // IMediaFilter
    STDMETHODIMP Stop() override {
        m_state = State_Stopped;
        StopDelivery();
        return S_OK;
    }
    STDMETHODIMP Pause() override {
        m_state = State_Paused;
        StartDelivery();
        return S_OK;
    }
    STDMETHODIMP Run(REFERENCE_TIME) override {
        m_state = State_Running;
        StartDelivery();
        return S_OK;
    }
    STDMETHODIMP GetState(DWORD, FILTER_STATE* state) override {
        if (!state) return E_POINTER;
        *state = m_state;
        return S_OK;
    }
    STDMETHODIMP SetSyncSource(IReferenceClock*) override { return S_OK; }
    STDMETHODIMP GetSyncSource(IReferenceClock** clock) override {
        if (!clock) return E_POINTER;
        *clock = nullptr;
        return S_OK;
    }

    // IBaseFilter
    STDMETHODIMP EnumPins(IEnumPins** out) override {
        if (!out) return E_POINTER;
        *out = new CEnumPins(m_pin);
        return *out ? S_OK : E_OUTOFMEMORY;
    }
    STDMETHODIMP FindPin(LPCWSTR id, IPin** pin) override {
        if (!id || !pin) return E_POINTER;
        if (lstrcmpiW(id, kPinName) != 0) return VFW_E_NOT_FOUND;
        *pin = m_pin;
        m_pin->AddRef();
        return S_OK;
    }
    STDMETHODIMP QueryFilterInfo(FILTER_INFO* info) override {
        if (!info) return E_POINTER;
        StringCchCopyW(info->achName, NUMELMS(info->achName), kFilterName);
        info->pGraph = m_graph;
        if (m_graph) m_graph->AddRef();
        return S_OK;
    }
    STDMETHODIMP JoinFilterGraph(IFilterGraph* graph, LPCWSTR) override {
        m_graph = graph;
        return S_OK;
    }
    STDMETHODIMP QueryVendorInfo(LPWSTR*) override { return E_NOTIMPL; }

    COutputPin* Pin() const { return m_pin; }

  private:
    void StartDelivery();
    void StopDelivery();
    void DeliverLoop();

    LONG m_ref;
    COutputPin* m_pin = nullptr;
    IFilterGraph* m_graph = nullptr;
    FILTER_STATE m_state = State_Stopped;
    std::thread m_thread;
    std::atomic<bool> m_running{false};
};

/* ------------------------------ pin behaviour ------------------------------ */

STDMETHODIMP COutputPin::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IPin) {
        *ppv = static_cast<IPin*>(this);
        AddRef();
        return S_OK;
    }
    if (riid == IID_IAMStreamConfig) {
        *ppv = static_cast<IAMStreamConfig*>(this);
        AddRef();
        return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
}

STDMETHODIMP COutputPin::Connect(IPin* receivePin, const AM_MEDIA_TYPE* requested) {
    if (!receivePin) return E_POINTER;
    if (m_input) return VFW_E_ALREADY_CONNECTED;

    IMemInputPin* input = nullptr;
    if (FAILED(receivePin->QueryInterface(IID_IMemInputPin, (void**)&input)) || !input) {
        return VFW_E_TYPE_NOT_ACCEPTED;
    }

    // Honour the requested size when it makes sense, otherwise offer 1080p and
    // let the consumer scale. DirectShow's own negotiation is more elaborate,
    // but every real consumer either passes a type here or calls SetFormat.
    SIZE wanted = requested ? SizeOfType(requested) : m_size;
    AM_MEDIA_TYPE* mt = MakeVideoType(wanted);
    if (!mt) {
        input->Release();
        return E_OUTOFMEMORY;
    }

    HRESULT hr = receivePin->ReceiveConnection(this, mt);
    if (FAILED(hr)) {
        DeleteMediaType(mt);
        input->Release();
        return hr;
    }

    m_downstream = receivePin;
    m_downstream->AddRef();
    m_input = input;
    m_type = *mt;
    m_hasType = true;
    m_size = wanted;
    CoTaskMemFree(mt);  // shallow copy above; only the struct shell is freed
    return S_OK;
}

STDMETHODIMP COutputPin::Disconnect() {
    if (!m_input) return S_FALSE;
    m_input->Release();
    m_input = nullptr;
    if (m_downstream) {
        m_downstream->Release();
        m_downstream = nullptr;
    }
    if (m_hasType) {
        FreeMediaType(m_type);
        m_hasType = false;
    }
    return S_OK;
}

STDMETHODIMP COutputPin::ConnectedTo(IPin** pin) {
    if (!pin) return E_POINTER;
    if (!m_downstream) {
        *pin = nullptr;
        return VFW_E_NOT_CONNECTED;
    }
    *pin = m_downstream;
    m_downstream->AddRef();
    return S_OK;
}

STDMETHODIMP COutputPin::ConnectionMediaType(AM_MEDIA_TYPE* mt) {
    if (!mt) return E_POINTER;
    if (!m_hasType) return VFW_E_NOT_CONNECTED;
    AM_MEDIA_TYPE* copy = CopyMediaType(&m_type);
    if (!copy) return E_OUTOFMEMORY;
    *mt = *copy;
    CoTaskMemFree(copy);
    return S_OK;
}

STDMETHODIMP COutputPin::QueryPinInfo(PIN_INFO* info) {
    if (!info) return E_POINTER;
    info->pFilter = static_cast<IBaseFilter*>(m_owner);
    if (info->pFilter) info->pFilter->AddRef();
    info->dir = PINDIR_OUTPUT;
    StringCchCopyW(info->achName, NUMELMS(info->achName), kPinName);
    return S_OK;
}

STDMETHODIMP COutputPin::QueryAccept(const AM_MEDIA_TYPE* mt) {
    return IsOurType(mt) ? S_OK : S_FALSE;
}

STDMETHODIMP COutputPin::EnumMediaTypes(IEnumMediaTypes** out) {
    if (!out) return E_POINTER;
    *out = new CEnumMediaTypes(0);
    return *out ? S_OK : E_OUTOFMEMORY;
}

STDMETHODIMP COutputPin::SetFormat(AM_MEDIA_TYPE* mt) {
    if (!mt) return E_POINTER;
    if (!IsOurType(mt)) return VFW_E_INVALIDMEDIATYPE;
    if (m_hasType) FreeMediaType(m_type);
    AM_MEDIA_TYPE* copy = CopyMediaType(mt);
    if (!copy) return E_OUTOFMEMORY;
    m_type = *copy;
    m_hasType = true;
    m_size = SizeOfType(mt);
    CoTaskMemFree(copy);
    return S_OK;
}

STDMETHODIMP COutputPin::GetFormat(AM_MEDIA_TYPE** mt) {
    if (!mt) return E_POINTER;
    *mt = m_hasType ? CopyMediaType(&m_type) : MakeVideoType(m_size);
    return *mt ? S_OK : E_OUTOFMEMORY;
}

STDMETHODIMP COutputPin::GetStreamCaps(int index, AM_MEDIA_TYPE** mt, BYTE* caps) {
    if (!mt || !caps) return E_POINTER;
    if (index < 0 || index >= kSizeCount) return S_FALSE;

    const SIZE& size = kSizes[index];
    *mt = MakeVideoType(size);
    if (!*mt) return E_OUTOFMEMORY;

    auto* sc = (VIDEO_STREAM_CONFIG_CAPS*)caps;
    ZeroMemory(sc, sizeof(*sc));
    sc->guid = FORMAT_VideoInfo;
    sc->VideoStandard = AnalogVideo_None;
    sc->InputSize = size;
    sc->MinCroppingSize = size;
    sc->MaxCroppingSize = size;
    sc->CropGranularityX = 1;
    sc->CropGranularityY = 1;
    sc->CropAlignX = 1;
    sc->CropAlignY = 1;
    sc->MinOutputSize = size;
    sc->MaxOutputSize = size;
    sc->OutputGranularityX = 1;
    sc->OutputGranularityY = 1;
    sc->MinFrameInterval = kFrameDuration;
    sc->MaxFrameInterval = kFrameDuration;
    sc->MinBitsPerSecond = (long)(size.cx * size.cy * 8 * kFrameRate / 50);
    sc->MaxBitsPerSecond = (long)(size.cx * size.cy * 8 * kFrameRate);
    return S_OK;
}

/* ------------------------------ frame delivery ----------------------------- */

void CVirtualCam::StartDelivery() {
    if (m_running.exchange(true)) return;
    m_thread = std::thread([this] { DeliverLoop(); });
}

void CVirtualCam::StopDelivery() {
    if (!m_running.exchange(false)) return;
    if (m_thread.joinable()) m_thread.join();
}

void CVirtualCam::DeliverLoop() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);

    FramePuller puller;
    std::vector<BYTE> jpeg;
    std::vector<BYTE> pixels;

    IMemAllocator* allocator = nullptr;
    IMemInputPin* input = nullptr;

    const DWORD frameMs = 1000 / kFrameRate;
    LARGE_INTEGER freq{};
    QueryPerformanceFrequency(&freq);
    LARGE_INTEGER next{};
    QueryPerformanceCounter(&next);

    while (m_running) {
        // Re-resolve the downstream pin every iteration: a reconnect replaces it.
        IMemInputPin* current = m_pin ? m_pin->Downstream() : nullptr;
        if (current != input) {
            if (allocator) {
                allocator->Decommit();
                allocator->Release();
                allocator = nullptr;
            }
            input = current;
            if (input) {
                if (SUCCEEDED(input->GetAllocator(&allocator)) && allocator) {
                    ALLOCATOR_PROPERTIES req{}, actual{};
                    SIZE size = m_pin->CurrentSize();
                    req.cBuffers = 3;
                    req.cbBuffer = (long)(size.cx * size.cy * 4);
                    req.cbAlign = 1;
                    req.cbPrefix = 0;
                    allocator->SetProperties(&req, &actual);
                    allocator->Commit();
                }
            }
        }

        if (input && allocator) {
            SIZE size = m_pin->CurrentSize();
            const size_t bytes = (size_t)size.cx * size.cy * 4;
            if (pixels.size() != bytes) pixels.resize(bytes);

            if (puller.Pull(jpeg) && puller.Decode(jpeg, size.cx, size.cy, pixels.data(),
                                                   size.cx * 4)) {
                IMediaSample* sample = nullptr;
                if (SUCCEEDED(allocator->GetBuffer(&sample, nullptr, nullptr, 0)) && sample) {
                    BYTE* dst = nullptr;
                    if (SUCCEEDED(sample->GetPointer(&dst)) && dst) {
                        const size_t copy = min(bytes, (size_t)sample->GetSize());
                        memcpy(dst, pixels.data(), copy);
                        sample->SetActualDataLength((long)copy);
                        LARGE_INTEGER stamp{};
                        QueryPerformanceCounter(&stamp);
                        REFERENCE_TIME now = stamp.QuadPart * 10000000 / freq.QuadPart;
                        sample->SetTime(&now, nullptr);
                        sample->SetSyncPoint(TRUE);
                        input->Receive(sample);
                    }
                    sample->Release();
                }
            }
        }

        // Pace to 30 fps without drifting.
        next.QuadPart += (freq.QuadPart * frameMs) / 1000;
        LARGE_INTEGER now{};
        QueryPerformanceCounter(&now);
        LONGLONG waitMs = (next.QuadPart - now.QuadPart) * 1000 / freq.QuadPart;
        if (waitMs > 0) {
            Sleep((DWORD)waitMs);
        } else if (waitMs < -200) {
            next = now;
        }
    }

    if (allocator) {
        allocator->Decommit();
        allocator->Release();
    }
    puller.Close();
    CoUninitialize();
}

/* ------------------------------- class factory ----------------------------- */

class CClassFactory : public IClassFactory {
  public:
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_IClassFactory) {
            *ppv = static_cast<IClassFactory*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return 2; }
    STDMETHODIMP_(ULONG) Release() override { return 1; }

    STDMETHODIMP CreateInstance(IUnknown* outer, REFIID riid, void** ppv) override {
        if (outer) return CLASS_E_NOAGGREGATION;
        if (!ppv) return E_POINTER;
        auto* filter = new CVirtualCam();
        if (!filter) return E_OUTOFMEMORY;
        HRESULT hr = filter->QueryInterface(riid, ppv);
        filter->Release();
        return hr;
    }
    STDMETHODIMP LockServer(BOOL) override { return S_OK; }
};

/* ------------------------------ registration ------------------------------- */

static const wchar_t* kClsidText = L"{7B1E9C2A-4D3F-4A6B-9E21-5C8D0F3A7B14}";

static LONG SetKeyValue(HKEY root, const std::wstring& subkey, const wchar_t* name,
                        const std::wstring& value) {
    HKEY key = nullptr;
    LONG rc = RegCreateKeyExW(root, subkey.c_str(), 0, nullptr, 0, KEY_WRITE, nullptr, &key, nullptr);
    if (rc != ERROR_SUCCESS) return rc;
    rc = RegSetValueExW(key, name, 0, REG_SZ, (const BYTE*)value.c_str(),
                        (DWORD)((value.size() + 1) * sizeof(wchar_t)));
    RegCloseKey(key);
    return rc;
}

static LONG DeleteKeyTree(HKEY root, const std::wstring& subkey) {
    return RegDeleteTreeW(root, subkey.c_str());
}

static HRESULT RegisterFilter(BOOL install) {
    std::wstring clsidKey = std::wstring(L"CLSID\\") + kClsidText;
    std::wstring instanceKey = std::wstring(L"CLSID\\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\\Instance\\") +
                               kClsidText;

    if (!install) {
        DeleteKeyTree(HKEY_CLASSES_ROOT, instanceKey);
        DeleteKeyTree(HKEY_CLASSES_ROOT, clsidKey);
        return S_OK;
    }

    wchar_t module[MAX_PATH]{};
    if (!GetModuleFileNameW(g_hInst, module, MAX_PATH)) return E_FAIL;

    if (SetKeyValue(HKEY_CLASSES_ROOT, clsidKey, nullptr, kFilterName) != ERROR_SUCCESS) return E_FAIL;
    if (SetKeyValue(HKEY_CLASSES_ROOT, clsidKey + L"\\InprocServer32", nullptr, module) !=
        ERROR_SUCCESS) {
        return E_FAIL;
    }
    if (SetKeyValue(HKEY_CLASSES_ROOT, clsidKey + L"\\InprocServer32", L"ThreadingModel", L"Both") !=
        ERROR_SUCCESS) {
        return E_FAIL;
    }

    // The video input device category is what makes it show up in the list.
    if (SetKeyValue(HKEY_CLASSES_ROOT, instanceKey, nullptr, kFilterName) != ERROR_SUCCESS) return E_FAIL;
    if (SetKeyValue(HKEY_CLASSES_ROOT, instanceKey, L"CLSID", kClsidText) != ERROR_SUCCESS) return E_FAIL;
    if (SetKeyValue(HKEY_CLASSES_ROOT, instanceKey, L"FriendlyName", kFilterName) != ERROR_SUCCESS) {
        return E_FAIL;
    }
    return S_OK;
}

/* --------------------------------- exports --------------------------------- */

// The four exports below are already declared by combaseapi.h / olectl.h with
// STDAPI linkage, so they must be defined exactly that way; the .def file is
// what actually exports them.
STDAPI DllGetClassObject(REFCLSID rclsid, REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (rclsid != CLSID_PhoneBridgeCamera) return CLASS_E_CLASSNOTAVAILABLE;
    auto* factory = new CClassFactory();
    if (!factory) return E_OUTOFMEMORY;
    HRESULT hr = factory->QueryInterface(riid, ppv);
    if (FAILED(hr)) delete factory;
    return hr;
}

STDAPI DllCanUnloadNow() { return S_FALSE; }

STDAPI DllRegisterServer() { return RegisterFilter(TRUE); }

STDAPI DllUnregisterServer() { return RegisterFilter(FALSE); }

BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        g_hInst = module;
        DisableThreadLibraryCalls(module);
    }
    return TRUE;
}
