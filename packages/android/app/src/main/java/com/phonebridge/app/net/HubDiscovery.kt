package com.phonebridge.app.net

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.util.Log
import com.phonebridge.app.util.Protocol

data class DiscoveredHub(val name: String, val host: String, val port: Int)

/**
 * mDNS discovery of the desktop hub (`_phonebridge._tcp`). Discovery is a
 * convenience only — the user can always type the IP shown on the PC.
 */
class HubDiscovery(
    private val context: Context,
    private val onUpdate: (List<DiscoveredHub>) -> Unit,
) {
    private val nsd: NsdManager? = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private var listener: NsdManager.DiscoveryListener? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private val found = linkedMapOf<String, DiscoveredHub>()

    fun start() {
        stop()
        if (nsd == null) return
        acquireMulticastLock()

        val discovery = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) = Unit
            override fun onDiscoveryStopped(serviceType: String) = Unit
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "discovery failed: $errorCode")
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit

            override fun onServiceFound(info: NsdServiceInfo) {
                Log.d(TAG, "found ${info.serviceName}")
                resolve(info)
            }

            override fun onServiceLost(info: NsdServiceInfo) {
                found.remove(info.serviceName)
                publish()
            }
        }
        listener = discovery
        runCatching { nsd?.discoverServices(Protocol.MDNS_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discovery) }
            .onFailure { Log.w(TAG, "discoverServices: ${it.message}") }
    }

    @Suppress("DEPRECATION")
    private fun resolve(info: NsdServiceInfo) {
        runCatching {
            nsd?.resolveService(info, object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                    Log.d(TAG, "resolve failed ${serviceInfo.serviceName}: $errorCode")
                }

                override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                    val host = serviceInfo.host?.hostAddress ?: return
                    found[serviceInfo.serviceName] = DiscoveredHub(
                        name = serviceInfo.serviceName,
                        host = host,
                        port = serviceInfo.port,
                    )
                    publish()
                }
            })
        }.onFailure { Log.w(TAG, "resolveService: ${it.message}") }
    }

    private fun publish() {
        onUpdate(found.values.sortedBy { it.name })
    }

    private fun acquireMulticastLock() {
        runCatching {
            val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
            multicastLock = wifi.createMulticastLock("phonebridge-mdns").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    fun stop() {
        listener?.let { l -> runCatching { nsd?.stopServiceDiscovery(l) } }
        listener = null
        runCatching {
            if (multicastLock?.isHeld == true) multicastLock?.release()
        }
        multicastLock = null
        found.clear()
    }

    private companion object {
        const val TAG = "PB-Discovery"
    }
}
