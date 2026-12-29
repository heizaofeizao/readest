import React from 'react';
import { VscEdit } from 'react-icons/vsc';

import { useEnv } from '@/context/EnvContext';
import { useBookData } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useEditPanelStore } from '@/store/editPanelStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import Button from '@/components/Button';

interface EditTogglerProps {
  bookKey: string;
}

// The header-bar button for the in-reader EPUB editing panel. Only shows for
// EPUB books (the only format whose file content we can edit in place).
const EditToggler: React.FC<EditTogglerProps> = ({ bookKey }) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const bookData = useBookData(bookKey);
  const isEditPanelVisible = useEditPanelStore((s) => s.isEditPanelVisible);
  const toggleEditPanel = useEditPanelStore((s) => s.toggleEditPanel);
  const setHoveredBookKey = useReaderStore((s) => s.setHoveredBookKey);
  const sideBarBookKey = useSidebarStore((s) => s.sideBarBookKey);
  const setSideBarBookKey = useSidebarStore((s) => s.setSideBarBookKey);
  const iconSize18 = useResponsiveSize(18);

  const isEditable = bookData?.book?.format === 'EPUB';
  if (!isEditable) return null;

  const handleToggleEditPanel = () => {
    if (appService?.isMobile) {
      setHoveredBookKey('');
    }
    if (sideBarBookKey === bookKey) {
      toggleEditPanel();
    } else {
      setSideBarBookKey(bookKey);
      if (!isEditPanelVisible) toggleEditPanel();
    }
  };

  return (
    <Button
      icon={<VscEdit size={iconSize18} className='text-base-content' />}
      onClick={handleToggleEditPanel}
      label={_('Edit Book Content')}
    ></Button>
  );
};

export default EditToggler;
