package com.tyust.course.academic.plugin

import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.tyust.course.ui.system.GlassPageScaffold
import io.github.x07xh.xiaoxu.NativeSchoolConnectActivity
import org.json.JSONArray
import org.json.JSONObject

/**
 * Native Service Extension entry for NCWU water/electricity.
 *
 * The official WebView owns its own school session. This page only launches
 * the fixed read-only query flow; no token, room coordinate or account data is
 * copied into the cloud client or persisted by this screen.
 */
@Composable
internal fun CampusUtilitiesServiceScreen(
    title: String,
    schoolName: String,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    var message by remember { mutableStateOf("") }
    val page = remember(schoolName) {
        JSONObject().put("pageId", BundledServiceProviders.CAMPUS_UTILITIES_PAGE)
            .put("title", title)
            .put("blocks", JSONArray()
                .put(JSONObject()
                    .put("id", "campus_utilities_overview")
                    .put("type", "profile")
                    .put("title", "校园水电只读服务")
                    .put("subtitle", "$schoolName · 学校官方服务")
                    .put("details", JSONArray()
                        .put("支持本人有权限房间的水费、电费月度用量查询")
                        .put("学校账号只在官方 WebView 内登录")
                        .put("查询使用学校固定只读接口，不执行缴费、充值或房间修改")
                        .put("查询结果仅在当前官方页面展示，不上传校序云端")
                        .put("余额与房间所有权不会根据用量响应推断"))
                    .put("badge", "官方会话 · 只读"))
                .put(JSONObject()
                    .put("id", "campus_utilities_status")
                    .put("type", "notice")
                    .put("tone", "warning")
                    .put("text", "目前采用手动查询。每次查询前请确认学校官方页面已由本人登录，并只输入本人有权查询的房间坐标。接口回包未提供的字段不会显示为余额或账户状态。"))
                .put(JSONObject()
                    .put("id", "campus_utilities_actions")
                    .put("type", "actions")
                    .put("title", "查询入口")
                    .put("items", JSONArray().put(
                        JSONObject()
                            .put("label", "打开官方校园服务并查询水电")
                            .put("action", JSONObject()
                                .put("type", "action")
                                .put("actionId", "campus.utilities.open")))))
        )
    }
    val layout = remember(context, schoolName) {
        ServicePageLayout(context, "${schoolName}:${BundledServiceProviders.CLOUD_MESSAGES_ID}:campus-utilities")
    }
    val blocks = remember(page.toString()) { layout.order(page) }
    val hidden = remember(page.toString()) { layout.hidden(BundledServiceProviders.CAMPUS_UTILITIES_PAGE) }

    GlassPageScaffold(
        title = title,
        subtitle = "$schoolName · 校园服务",
        onBack = onBack
    ) { padding ->
        Column(
            Modifier.fillMaxSize()
                .padding(top = padding.calculateTopPadding())
                .verticalScroll(rememberScrollState())
                .padding(
                    start = 20.dp,
                    end = 20.dp,
                    top = 8.dp,
                    bottom = padding.calculateBottomPadding() + 24.dp
                ),
            verticalArrangement = Arrangement.spacedBy(18.dp)
        ) {
            if (message.isNotBlank()) {
                ServicePageBlock(
                    JSONObject().put("id", "campus_utilities_action_result")
                        .put("type", "notice").put("tone", "warning").put("text", message),
                    enabled = true,
                    onAction = {}
                )
            }
            blocks.filter { it.getString("id") !in hidden }.forEach { block ->
                ServicePageBlock(block, enabled = true) { action ->
                    when (action.optString("actionId")) {
                        "campus.utilities.open" -> runCatching {
                            context.startActivity(
                                Intent(context, NativeSchoolConnectActivity::class.java)
                                    .putExtra(
                                        NativeSchoolConnectActivity.EXTRA_PROVIDER,
                                        "campus_utilities"
                                    )
                            )
                        }.onFailure {
                            message = "无法打开学校官方查询页面，请稍后重试。"
                        }
                    }
                }
            }
        }
    }
}
