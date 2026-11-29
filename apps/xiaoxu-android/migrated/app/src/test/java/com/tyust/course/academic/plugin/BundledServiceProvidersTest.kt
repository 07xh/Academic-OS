package com.tyust.course.academic.plugin

import com.tyust.course.model.SchoolConfig
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class BundledServiceProvidersTest {
    private val assets = File("src/main/assets")

    @Test fun ncwuMessageEntryUsesTheExistingServiceExtensionSlots() {
        val packages = BundledServiceProviders.load { File(assets, it).readBytes() }
        val pkg = packages.getValue(BundledServiceProviders.CLOUD_MESSAGES_ID)
        assertTrue(pkg.bundled)
        assertFalse(pkg.official)
        assertTrue(pkg.manifest.isService)
        assertEquals("messages", pkg.manifest.service!!.getJSONArray("pages")
            .getJSONObject(0).getString("id"))

        val school = SchoolConfig("ncwu", "华北水利水电大学", "jwmis.ncwu.edu.cn", "https")
        assertTrue(ServicePluginContract.matches(pkg.manifest, school))
        val home = ServiceEntryPreferences.declared(listOf(pkg), school, "home")
        assertEquals(setOf("消息中心", "第二课堂", "任务中心", "校园水电"),
            home.map { it.declaration.getString("title") }.toSet())
        val taskEntry = home.single { it.declaration.getString("title") == "任务中心" }
        val utilitiesEntry = home.single { it.declaration.getString("title") == "校园水电" }
        assertEquals(BundledServiceProviders.TASK_CENTER_PAGE,
            taskEntry.declaration.getString("pageId"))
        assertEquals(BundledServiceProviders.CAMPUS_UTILITIES_PAGE,
            utilitiesEntry.declaration.getString("pageId"))
        assertEquals(BundledServiceProviders.SECOND_CLASS_PAGE,
            BundledServiceProviders.resolveNativePageId(pkg, BundledServiceProviders.SECOND_CLASS_PAGE))
        assertEquals(BundledServiceProviders.CAMPUS_UTILITIES_PAGE,
            BundledServiceProviders.resolveNativePageId(pkg, BundledServiceProviders.CAMPUS_UTILITIES_PAGE))
        assertEquals(BundledServiceProviders.CLOUD_MESSAGES_PAGE,
            BundledServiceProviders.resolveNativePageId(pkg, "unlisted-page"))
        for (placement in listOf("schedule", "grades")) {
            val entries = ServiceEntryPreferences.declared(listOf(pkg), school, placement)
            assertEquals(setOf("消息中心", "任务中心"),
                entries.map { it.declaration.getString("title") }.toSet())
            val messageEntry = entries.single { it.declaration.getString("title") == "消息中心" }
            val taskEntry = entries.single { it.declaration.getString("title") == "任务中心" }
            assertEquals(BundledServiceProviders.CLOUD_MESSAGES_PAGE,
                messageEntry.declaration.getString("pageId"))
            assertEquals(BundledServiceProviders.TASK_CENTER_PAGE,
                taskEntry.declaration.getString("pageId"))
        }
    }

    @Test fun bundledServiceIsNotMarkedAsAnOfficialCatalogSignature() {
        val pkg = BundledServiceProviders.load { File(assets, it).readBytes() }
            .getValue(BundledServiceProviders.CLOUD_MESSAGES_ID)
        assertFalse(pkg.official)
        assertTrue(pkg.bundled)
        assertEquals(emptySet<String>(), pkg.manifest.permissions)
        assertTrue(pkg.manifest.network.isEmpty())
    }
}
