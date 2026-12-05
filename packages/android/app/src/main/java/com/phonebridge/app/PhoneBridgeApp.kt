package com.phonebridge.app

import android.app.Application

class PhoneBridgeApp : Application() {

    lateinit var controller: BridgeController
        private set

    override fun onCreate() {
        super.onCreate()
        controller = BridgeController(this)
        controller.start()
    }
}
