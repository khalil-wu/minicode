import type { useI18n } from "../i18n";
import type { ConversationMenuProps, SelectedChatMenu } from "./ConversationMenu";
import { conversationMenuIcons as icons } from "./ConversationMenuIcons";
import type { SidebarMenuItem } from "./SidebarNativeMenu";

type OrganizationProps = Pick<ConversationMenuProps, "currentProject" | "sectionOptions" | "currentSection" |
  "onSectionChange" | "onNewSection" | "projectOptions"> & {
  onProjectChange?: ConversationMenuProps["onProjectChange"];
  selected?: SelectedChatMenu;
};

// Z14h uses the same organization group for the sidebar and chat title.
export function threadOrganizationItems(props: OrganizationProps, formatMessage: ReturnType<typeof useI18n>["formatMessage"]): SidebarMenuItem[] {
  const { selected, currentProject = "" } = props;
  const { projectOptions = [], onProjectChange } = selected ?? props;
  const { sectionOptions = [], currentSection, onSectionChange, onNewSection } = selected ?? props;
  const otherProjects = selected ? projectOptions : projectOptions.filter((project) => project.id !== currentProject);
  const canRemoveProject = selected ? selected.canRemoveProject : Boolean(currentProject);
  const currentProjectName = currentProject
    ? (projectOptions.find((project) => project.id === currentProject)?.name ?? currentProject)
    : "";
  const assignedSection = sectionOptions.find((section) => section.id === currentSection);
  const projectItems = !onProjectChange ? [] : [
    ...otherProjects.map((project) => ({
      label: project.name,
      onClick: () => onProjectChange(project.id),
    })),
    ...(canRemoveProject && otherProjects.length > 0 ? [{ label: "", separator: true }] : []),
    ...(canRemoveProject ? [{
      label: selected ? formatMessage({ id: "sidebar.threadProject.removeSelectionFromProjects" })
        : formatMessage({ id: "sidebar.threadProject.removeFromProject" }, { projectName: currentProjectName }),
      icon: icons.removeProject,
      onClick: () => onProjectChange(""),
    }] : []),
  ];
  return [
    ...(projectItems.length > 0 ? [{
      label: formatMessage({ id: "threadHeader.moveToProject" }),
      icon: icons.project,
      submenu: projectItems,
    }] : []),
    ...(onSectionChange && onNewSection ? [{
      label: formatMessage({ id: "sidebarCustomSections.moveTo" }),
      icon: icons.section,
      submenu: [
        ...sectionOptions.map((section) => ({
          label: section.name,
          nativeIcon: icons.section,
          leadingCheckIcon: icons.checked,
          checkType: "checkbox" as const,
          checked: section.id === currentSection,
          onClick: () => onSectionChange(section.id === currentSection ? null : section.id),
        })),
        ...(assignedSection || selected?.canRemoveFromSection ? [{
          label: assignedSection ? formatMessage({ id: "sidebarElectron.customSection.removeFromSection" }, { section: assignedSection.name })
            : formatMessage({ id: "sidebarCustomSections.removeFromSection" }),
          icon: icons.removeSection,
          onClick: () => onSectionChange(null),
        }] : []),
        ...(sectionOptions.length > 0 ? [{ label: "", separator: true }] : []),
        { label: formatMessage({ id: "sidebarCustomSections.newSection" }), icon: icons.newSection, onClick: onNewSection },
      ],
    }] : []),
  ];
}
