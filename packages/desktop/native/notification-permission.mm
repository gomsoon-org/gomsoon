// Electron shows a notification the user has not allowed as if it had gone through, and has no
// way to ask. This reads what macOS knows: "allowed", "denied", "not_determined" or "unknown".
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

static NSString *Describe(UNNotificationSettings *settings) {
  switch (settings.authorizationStatus) {
    case UNAuthorizationStatusNotDetermined:
      return @"not_determined";
    case UNAuthorizationStatusDenied:
      return @"denied";
    default:
      break;
  }
  // Allowed, but shown neither as a banner nor in Notification Center. The lock screen alone does
  // not count: someone using the Mac would see nothing.
  BOOL visible = settings.alertSetting == UNNotificationSettingEnabled ||
                 settings.notificationCenterSetting == UNNotificationSettingEnabled;
  return visible ? @"allowed" : @"denied";
}

static napi_value Permission(napi_env env, napi_callback_info info) {
  __block NSString *answer = nil;
  BOOL answered = NO;
  @try {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [[UNUserNotificationCenter currentNotificationCenter]
        getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
          answer = Describe(settings);
          dispatch_semaphore_signal(done);
        }];
    // The handler runs on another queue, within milliseconds.
    answered = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0;
  } @catch (NSException *exception) {
    // A process without an app bundle has no notification center.
  }
  // Read only once the handler is known to be done with it.
  const char *result = answered && answer != nil ? answer.UTF8String : "unknown";
  napi_value value;
  napi_create_string_utf8(env, result, NAPI_AUTO_LENGTH, &value);
  return value;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value function;
  napi_create_function(env, "permission", NAPI_AUTO_LENGTH, Permission, nullptr, &function);
  napi_set_named_property(env, exports, "permission", function);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
