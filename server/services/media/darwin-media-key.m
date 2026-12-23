// macOS 原生后台媒体键投递辅助组件（纯公开 AppKit + CoreGraphics + IOKit 键值常量）。
// 仅用于标准系统媒体键事件（NX_KEYTYPE_PLAY / NEXT / PREVIOUS），不初始化 NSApplication，
// 不访问任何私有框架或绕过系统访问控制。
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <IOKit/hidsystem/ev_keymap.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int build_and_verify_pair(int key_type, CGEventRef *out_down, CGEventRef *out_up) {
    NSEvent *down = [NSEvent otherEventWithType:NSEventTypeSystemDefined
                                       location:NSZeroPoint
                                  modifierFlags:0xa00
                                      timestamp:0
                                   windowNumber:0
                                        context:nil
                                        subtype:8
                                          data1:((NSInteger)key_type << 16) | (0xa << 8)
                                          data2:-1];
    NSEvent *up = [NSEvent otherEventWithType:NSEventTypeSystemDefined
                                     location:NSZeroPoint
                                modifierFlags:0xb00
                                    timestamp:0
                                 windowNumber:0
                                      context:nil
                                      subtype:8
                                        data1:((NSInteger)key_type << 16) | (0xb << 8)
                                        data2:-1];
    if (down == nil || up == nil) {
        fprintf(stderr, "ERR:EVENT_CREATE_FAILED\n");
        return 1;
    }

    CGEventRef down_cg = [down CGEvent];
    CGEventRef up_cg = [up CGEvent];
    if (down_cg == NULL || up_cg == NULL) {
        fprintf(stderr, "ERR:CGEVENT_NULL\n");
        return 2;
    }

    if (CGEventGetType(down_cg) != (CGEventType)NSEventTypeSystemDefined ||
        CGEventGetType(up_cg) != (CGEventType)NSEventTypeSystemDefined) {
        fprintf(stderr, "ERR:CGEVENT_TYPE_MISMATCH\n");
        return 3;
    }

    if ((CGEventGetFlags(down_cg) & 0xff00ULL) != 0xa00ULL ||
        (CGEventGetFlags(up_cg) & 0xff00ULL) != 0xb00ULL) {
        fprintf(stderr, "ERR:CGEVENT_FLAGS_MISMATCH\n");
        return 4;
    }

    if (out_down != NULL && out_up != NULL) {
        CFRetain(down_cg);
        CFRetain(up_cg);
        *out_down = down_cg;
        *out_up = up_cg;
    }
    return 0;
}

static int run_self_test(void) {
    const int keys[3] = { NX_KEYTYPE_PLAY, NX_KEYTYPE_NEXT, NX_KEYTYPE_PREVIOUS };
    for (int i = 0; i < 3; i++) {
        int rc = build_and_verify_pair(keys[i], NULL, NULL);
        if (rc != 0) {
            return rc;
        }
    }
    printf("SELFTEST_OK\n");
    return 0;
}

static int post_media_key(int key_type) {
    if (!CGPreflightPostEventAccess()) {
        fprintf(stderr, "ERR:NO_POST_EVENT_ACCESS\n");
        return 5;
    }

    CGEventRef down_cg = NULL;
    CGEventRef up_cg = NULL;
    int rc = build_and_verify_pair(key_type, &down_cg, &up_cg);
    if (rc != 0) {
        return rc;
    }

    CGEventPost(kCGHIDEventTap, down_cg);
    usleep(10000);
    CGEventPost(kCGHIDEventTap, up_cg);
    usleep(20000);

    CFRelease(down_cg);
    CFRelease(up_cg);

    printf("OK\n");
    return 0;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2 || argv[1] == NULL) {
            fprintf(stderr, "ERR:INVALID_ARG\n");
            return 1;
        }

        const char *arg = argv[1];
        if (strcmp(arg, "--check-access") == 0) {
            if (CGPreflightPostEventAccess()) {
                printf("ACCESS_OK\n");
                return 0;
            }
            fprintf(stderr, "ERR:NO_POST_EVENT_ACCESS\n");
            return 5;
        }
        if (strcmp(arg, "--self-test") == 0) {
            return run_self_test();
        }
        if (strcmp(arg, "play") == 0) {
            return post_media_key(NX_KEYTYPE_PLAY);
        }
        if (strcmp(arg, "next") == 0) {
            return post_media_key(NX_KEYTYPE_NEXT);
        }
        if (strcmp(arg, "prev") == 0) {
            return post_media_key(NX_KEYTYPE_PREVIOUS);
        }

        fprintf(stderr, "ERR:INVALID_ARG\n");
        return 1;
    }
}
